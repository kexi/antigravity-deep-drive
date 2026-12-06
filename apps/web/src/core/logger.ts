import { z } from "zod";

/**
 * AIエージェントおよび開発者が grep / jq / 自動調査で処理横断トレースを行うための
 * Zod スキーマ検証付き構造化ロガー（1イベント1行 JSON 出力）。
 */
export const LogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type LogLevel = z.infer<typeof LogLevelSchema>;

const LOG_LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export const TraceContextSchema = z.object({
  traceId: z.string().min(1),
  spanId: z.string().min(1),
  parentSpanId: z.string().optional(),
  operation: z.string().min(1),
});
export type TraceContext = z.infer<typeof TraceContextSchema>;

export const StructuredLogEntrySchema = z.object({
  timestamp: z.string().datetime(),
  level: LogLevelSchema,
  traceId: z.string().min(1),
  spanId: z.string().min(1),
  parentSpanId: z.string().optional(),
  module: z.string().min(1),
  event: z.string().min(1),
  message: z.string().min(1),
  durationMs: z.number().nonnegative().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type StructuredLogEntry = z.infer<typeof StructuredLogEntrySchema>;

declare global {
  interface Window {
    __DEEP_DRIVE_LOGS__?: StructuredLogEntry[];
  }
}

function isTestRuntime(): boolean {
  const globalProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  const isVitestProcess = Boolean(
    globalProcess?.env?.VITEST || globalProcess?.env?.NODE_ENV === "test",
  );
  if (isVitestProcess) {
    return true;
  }
  const importMetaEnv = (import.meta as { env?: { MODE?: string } }).env;
  return importMetaEnv?.MODE === "test";
}

export interface StructuredLoggerOptions {
  maxBufferSize?: number;
  consoleOutputEnabled?: boolean;
  minLevel?: LogLevel;
}

export class StructuredLogger {
  private ringBuffer: Array<StructuredLogEntry | undefined>;
  private ringHead = 0;
  private ringCount = 0;
  private readonly maxBufferSize: number;
  private rootTrace: TraceContext;
  private traceStack: TraceContext[] = [];
  private spanCounter = 0;
  private consoleOutputEnabled: boolean;
  private minLevel: LogLevel;

  constructor(options?: StructuredLoggerOptions) {
    this.maxBufferSize = Math.max(1, Math.floor(options?.maxBufferSize ?? 500));
    this.ringBuffer = Array.from<StructuredLogEntry | undefined>({ length: this.maxBufferSize });
    this.consoleOutputEnabled = options?.consoleOutputEnabled ?? !isTestRuntime();
    this.minLevel = options?.minLevel ?? "debug";
    this.rootTrace = {
      traceId: this.generateId("trc"),
      spanId: this.generateId("spn"),
      operation: "session.root",
    };
    this.bindBrowserGlobal();
  }

  /**
   * 一意で時系列ソート・grep しやすいプレフィックス付きIDを生成する。
   * How: タイムスタンプ36進数表現とカウンタを組み合わせて衝突しない識別子を作る。
   */
  private generateId(prefix: "trc" | "spn"): string {
    this.spanCounter += 1;
    const timePart = Date.now().toString(36);
    const countPart = this.spanCounter.toString(36).padStart(4, "0");
    return `${prefix}_${timePart}_${countPart}`;
  }

  private bindBrowserGlobal(): void {
    const isMissingWindow = typeof window === "undefined";
    if (isMissingWindow) {
      return;
    }
    try {
      Object.defineProperty(window, "__DEEP_DRIVE_LOGS__", {
        configurable: true,
        enumerable: true,
        get: () => this.getLogs(),
      });
    } catch {
      window.__DEEP_DRIVE_LOGS__ = this.getLogs();
    }
  }

  private pushToRingBuffer(entry: StructuredLogEntry): void {
    const writeIndex = (this.ringHead + this.ringCount) % this.maxBufferSize;
    this.ringBuffer[writeIndex] = entry;
    const isAtCapacity = this.ringCount === this.maxBufferSize;
    if (isAtCapacity) {
      this.ringHead = (this.ringHead + 1) % this.maxBufferSize;
    } else {
      this.ringCount += 1;
    }
  }

  private getCurrentActiveTrace(): TraceContext {
    const stackSize = this.traceStack.length;
    if (stackSize > 0) {
      return this.traceStack[stackSize - 1]!;
    }
    return this.rootTrace;
  }

  private createChildTrace(
    operation: string,
    options?: { inheritTrace?: boolean; parentTrace?: TraceContext },
  ): TraceContext {
    const baseTrace = options?.parentTrace ?? this.getCurrentActiveTrace();
    const shouldInherit = options?.inheritTrace ?? false;
    return TraceContextSchema.parse({
      traceId: shouldInherit ? baseTrace.traceId : this.generateId("trc"),
      spanId: this.generateId("spn"),
      parentSpanId: shouldInherit ? baseTrace.spanId : undefined,
      operation,
    });
  }

  private removeTraceFromStack(target: TraceContext): void {
    for (let i = this.traceStack.length - 1; i >= 0; i -= 1) {
      if (this.traceStack[i]?.spanId === target.spanId) {
        this.traceStack.splice(i, 1);
        return;
      }
    }
  }

  public setMinLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  public getMinLevel(): LogLevel {
    return this.minLevel;
  }

  public setConsoleOutputEnabled(enabled: boolean): void {
    this.consoleOutputEnabled = enabled;
  }

  /**
   * 現在のアクティブな TraceContext を取得する。
   */
  public getActiveTrace(): TraceContext {
    return { ...this.getCurrentActiveTrace() };
  }

  /**
   * 新しいトレース（または親トレースを引き継いだ子スパン）を開始する。
   * How: inheritTrace=true の場合は現在の traceId を維持し parentSpanId に現 spanId を設定する。
   */
  public startTrace(
    operation: string,
    options?: { inheritTrace?: boolean; parentTrace?: TraceContext },
  ): TraceContext {
    const nextTrace = this.createChildTrace(operation, options);
    this.rootTrace = nextTrace;
    return nextTrace;
  }

  /**
   * 同期処理に traceId / spanId を伝播させて実行し、開始・完了・所要時間を記録する。
   */
  public withTrace<T>(
    module: string,
    event: string,
    fn: (trace: TraceContext) => T,
    initialData?: Record<string, unknown>,
    options?: { parentTrace?: TraceContext },
  ): T {
    const trace = this.createChildTrace(`${module}.${event}`, {
      inheritTrace: true,
      parentTrace: options?.parentTrace,
    });
    this.traceStack.push(trace);
    const startMs = performance.now();

    try {
      const result = fn(trace);
      const durationMs = Number((performance.now() - startMs).toFixed(3));
      this.info(module, event, `${module}.${event} completed`, initialData ?? {}, {
        trace,
        durationMs,
      });
      return result;
    } catch (error) {
      const durationMs = Number((performance.now() - startMs).toFixed(3));
      this.error(
        module,
        `${event}.error`,
        error instanceof Error ? error.message : String(error),
        { ...initialData, errorName: error instanceof Error ? error.name : "UnknownError" },
        { trace, durationMs },
      );
      throw error;
    } finally {
      this.removeTraceFromStack(trace);
    }
  }

  /**
   * 非同期処理に traceId / spanId を伝播させて実行し、所要時間を構造化ログに記録する。
   * Why not 単一 activeTrace フィールドの上書き復元にしないか:
   * 複数の非同期スパンが `Promise.all` 等で並行実行された際、先発スパンの `finally` が
   * 後発スパンのコンテキストを巻き戻してトレース親子関係が破壊されるのを防ぐため、
   * スパン単位のスタック除去と明示的な `trace` 参照でコンテキストを分離する。
   */
  public async withAsyncTrace<T>(
    module: string,
    event: string,
    fn: (trace: TraceContext) => Promise<T>,
    initialData?: Record<string, unknown>,
    options?: { parentTrace?: TraceContext },
  ): Promise<T> {
    const trace = this.createChildTrace(`${module}.${event}`, {
      inheritTrace: true,
      parentTrace: options?.parentTrace,
    });
    this.traceStack.push(trace);
    const startMs = performance.now();

    try {
      const result = await fn(trace);
      const durationMs = Number((performance.now() - startMs).toFixed(3));
      this.info(module, event, `${module}.${event} completed`, initialData ?? {}, {
        trace,
        durationMs,
      });
      return result;
    } catch (error) {
      const durationMs = Number((performance.now() - startMs).toFixed(3));
      this.error(
        module,
        `${event}.error`,
        error instanceof Error ? error.message : String(error),
        { ...initialData, errorName: error instanceof Error ? error.name : "UnknownError" },
        { trace, durationMs },
      );
      throw error;
    } finally {
      this.removeTraceFromStack(trace);
    }
  }

  /**
   * Zod スキーマでログエントリを検証し、1イベント1行の JSON として出力・保存する。
   */
  public log(
    level: LogLevel,
    module: string,
    event: string,
    message: string,
    data: Record<string, unknown> = {},
    options?: { trace?: TraceContext; durationMs?: number },
  ): StructuredLogEntry {
    const trace = options?.trace ?? this.getCurrentActiveTrace();
    const rawEntry = {
      timestamp: new Date().toISOString(),
      level,
      traceId: trace.traceId,
      spanId: trace.spanId,
      parentSpanId: trace.parentSpanId,
      module,
      event,
      message,
      durationMs: options?.durationMs,
      data,
    };

    const validatedEntry = StructuredLogEntrySchema.parse(rawEntry);
    const isBelowMinLevel = LOG_LEVEL_WEIGHT[level] < LOG_LEVEL_WEIGHT[this.minLevel];
    if (isBelowMinLevel) {
      return validatedEntry;
    }

    this.pushToRingBuffer(validatedEntry);

    const shouldLogToConsole = this.consoleOutputEnabled;
    if (shouldLogToConsole) {
      const jsonLine = JSON.stringify(validatedEntry);
      const isErrorLevel = level === "error";
      const isWarnLevel = level === "warn";
      if (isErrorLevel) {
        console.error(jsonLine);
      } else if (isWarnLevel) {
        console.warn(jsonLine);
      } else {
        console.info(jsonLine);
      }
    }

    return validatedEntry;
  }

  public debug(
    module: string,
    event: string,
    message: string,
    data: Record<string, unknown> = {},
    options?: { trace?: TraceContext; durationMs?: number },
  ): StructuredLogEntry {
    return this.log("debug", module, event, message, data, options);
  }

  public info(
    module: string,
    event: string,
    message: string,
    data: Record<string, unknown> = {},
    options?: { trace?: TraceContext; durationMs?: number },
  ): StructuredLogEntry {
    return this.log("info", module, event, message, data, options);
  }

  public warn(
    module: string,
    event: string,
    message: string,
    data: Record<string, unknown> = {},
    options?: { trace?: TraceContext; durationMs?: number },
  ): StructuredLogEntry {
    return this.log("warn", module, event, message, data, options);
  }

  public error(
    module: string,
    event: string,
    message: string,
    data: Record<string, unknown> = {},
    options?: { trace?: TraceContext; durationMs?: number },
  ): StructuredLogEntry {
    return this.log("error", module, event, message, data, options);
  }

  /**
   * 蓄積された構造化ログ一覧を時系列順で取得する。
   */
  public getLogs(): StructuredLogEntry[] {
    const result: StructuredLogEntry[] = [];
    for (let i = 0; i < this.ringCount; i += 1) {
      const idx = (this.ringHead + i) % this.maxBufferSize;
      const entry = this.ringBuffer[idx];
      if (entry !== undefined) {
        result.push(entry);
      }
    }
    return result;
  }

  /**
   * 指定した traceId に紐づく全スパンのログを時系列順で抽出する。
   */
  public queryByTraceId(traceId: string): StructuredLogEntry[] {
    return this.getLogs().filter((entry) => entry.traceId === traceId);
  }

  /**
   * 指定した event 名に一致する構造化ログを抽出する。
   */
  public queryByEvent(event: string): StructuredLogEntry[] {
    return this.getLogs().filter((entry) => entry.event === event);
  }

  /**
   * ログバッファをクリアする（テスト用）。
   */
  public clear(): void {
    this.ringBuffer = Array.from<StructuredLogEntry | undefined>({ length: this.maxBufferSize });
    this.ringHead = 0;
    this.ringCount = 0;
  }
}

export const logger = new StructuredLogger();
