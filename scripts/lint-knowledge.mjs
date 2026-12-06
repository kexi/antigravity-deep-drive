#!/usr/bin/env node
/**
 * OKF (Open Knowledge Format) 検証スクリプト。
 * 外部依存ゼロ（Node.js 標準モジュールのみ）で以下を機械検証する:
 *  1. 全 knowledge/*.md の YAML frontmatter（title, tags, status, trust_signals）
 *  2. status: superseded 時の superseded_by 実在チェック
 *  3. tags が knowledge/tags.yml の統制語彙に含まれること
 *  4. knowledge/index.md と knowledge/*.md の双方向整合性（未登録・リンク切れゼロ）
 *  5. 本文中のリポジトリ内ファイルパス参照（`apps/web/...`, `blender/...`）の実在チェック
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const KNOWLEDGE_DIR = path.join(REPO_ROOT, "knowledge");
const VALID_STATUSES = new Set(["active", "superseded", "deprecated"]);

/**
 * knowledge/tags.yml から統制語彙タグ名を抽出する。
 */
function loadDefinedTags(tagsYmlPath) {
  const raw = fs.readFileSync(tagsYmlPath, "utf-8");
  const tags = new Set();
  for (const line of raw.split("\n")) {
    const match = line.match(/^\s*-\s*name:\s*([a-z0-9-]+)\s*$/);
    if (match) {
      tags.add(match[1]);
    }
  }
  return tags;
}

/**
 * 簡易 YAML frontmatter パーサ（OKF の主要フィールドを外部依存なしで抽出）。
 */
function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) {
    return null;
  }
  const block = match[1];
  const lines = block.split("\n");
  const result = {
    title: "",
    status: "",
    tags: [],
    superseded_by: [],
    hasTrustSignals: false,
    trustVerifiedDate: "",
    trustAuthor: "",
  };

  let currentListKey = null;
  let inTrustSignals = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const isBlankOrComment = trimmed.length === 0 || trimmed.startsWith("#");
    if (isBlankOrComment) {
      continue;
    }

    const isTopLevel = !rawLine.startsWith(" ") && !rawLine.startsWith("\t");
    if (isTopLevel) {
      currentListKey = null;
      inTrustSignals = false;

      const kv = rawLine.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
      if (!kv) {
        continue;
      }
      const key = kv[1];
      const val = kv[2].trim();

      if (key === "title") {
        result.title = val.replace(/^["']|["']$/g, "");
      } else if (key === "status") {
        result.status = val.replace(/^["']|["']$/g, "");
      } else if (key === "tags") {
        const isInlineArray = val.startsWith("[") && val.endsWith("]");
        if (isInlineArray) {
          const items = val
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
          result.tags.push(...items);
        } else {
          currentListKey = "tags";
        }
      } else if (key === "superseded_by") {
        const isInlineArray = val.startsWith("[") && val.endsWith("]");
        if (isInlineArray) {
          const items = val
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
          result.superseded_by.push(...items);
        } else if (val.length > 0) {
          result.superseded_by.push(val.replace(/^["']|["']$/g, ""));
        } else {
          currentListKey = "superseded_by";
        }
      } else if (key === "trust_signals") {
        result.hasTrustSignals = true;
        inTrustSignals = true;
      }
      continue;
    }

    if (currentListKey === "tags" || currentListKey === "superseded_by") {
      const itemMatch = trimmed.match(/^-\s*(.+)$/);
      if (itemMatch) {
        result[currentListKey].push(itemMatch[1].trim().replace(/^["']|["']$/g, ""));
      }
      continue;
    }

    if (inTrustSignals) {
      const subKv = trimmed.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
      if (subKv) {
        const subKey = subKv[1];
        const subVal = subKv[2].trim().replace(/^["']|["']$/g, "");
        if (subKey === "verified_date") {
          result.trustVerifiedDate = subVal;
        } else if (subKey === "author") {
          result.trustAuthor = subVal;
        }
      }
    }
  }

  return result;
}

function main() {
  const errors = [];
  const tagsYmlPath = path.join(KNOWLEDGE_DIR, "tags.yml");
  const indexMdPath = path.join(KNOWLEDGE_DIR, "index.md");

  const hasTagsYml = fs.existsSync(tagsYmlPath);
  if (!hasTagsYml) {
    console.error("[okf-lint] knowledge/tags.yml not found.");
    process.exit(1);
  }
  const hasIndexMd = fs.existsSync(indexMdPath);
  if (!hasIndexMd) {
    console.error("[okf-lint] knowledge/index.md not found.");
    process.exit(1);
  }

  const definedTags = loadDefinedTags(tagsYmlPath);
  const indexContent = fs.readFileSync(indexMdPath, "utf-8");

  const mdFiles = fs
    .readdirSync(KNOWLEDGE_DIR)
    .filter((f) => f.endsWith(".md") && f !== "index.md")
    .sort();

  const mdFileSet = new Set(mdFiles);

  // 1. index.md のリンク切れチェック
  const indexLinkRegex = /\]\((?:\.\/)?([^)/#]+\.md)\)/g;
  const linkedFiles = new Set();
  for (const match of indexContent.matchAll(indexLinkRegex)) {
    const target = match[1];
    linkedFiles.add(target);
    const exists = mdFileSet.has(target);
    if (!exists) {
      errors.push(`knowledge/index.md: broken link to "${target}"`);
    }
  }

  let activeCount = 0;
  let supersededCount = 0;

  // 2. 各ドキュメントの検証
  for (const fileName of mdFiles) {
    const filePath = path.join(KNOWLEDGE_DIR, fileName);
    const content = fs.readFileSync(filePath, "utf-8");

    const isInIndex = linkedFiles.has(fileName);
    if (!isInIndex) {
      errors.push(`${fileName}: not linked in knowledge/index.md`);
    }

    const fm = parseFrontmatter(content);
    if (!fm) {
      errors.push(`${fileName}: missing YAML frontmatter`);
      continue;
    }

    if (!fm.title) {
      errors.push(`${fileName}: missing "title" in frontmatter`);
    }
    if (fm.tags.length === 0) {
      errors.push(`${fileName}: missing "tags" in frontmatter`);
    }
    for (const tag of fm.tags) {
      const isDefined = definedTags.has(tag);
      if (!isDefined) {
        errors.push(`${fileName}: unknown tag "${tag}" (not in knowledge/tags.yml)`);
      }
    }

    const isValidStatus = VALID_STATUSES.has(fm.status);
    if (!isValidStatus) {
      errors.push(
        `${fileName}: invalid or missing "status" ("${fm.status}"); expected active|superseded|deprecated`,
      );
    } else if (fm.status === "active") {
      activeCount += 1;
    } else if (fm.status === "superseded") {
      supersededCount += 1;
      if (fm.superseded_by.length === 0) {
        errors.push(`${fileName}: status is "superseded" but "superseded_by" is missing`);
      }
      for (const refDoc of fm.superseded_by) {
        const refExists = mdFileSet.has(refDoc);
        if (!refExists) {
          errors.push(`${fileName}: superseded_by target "${refDoc}" does not exist`);
        }
      }
    }

    if (!fm.hasTrustSignals) {
      errors.push(`${fileName}: missing "trust_signals" block in frontmatter`);
    } else {
      if (!fm.trustVerifiedDate) {
        errors.push(`${fileName}: missing "trust_signals.verified_date"`);
      }
      if (!fm.trustAuthor) {
        errors.push(`${fileName}: missing "trust_signals.author"`);
      }
    }

    // 3. 本文中のリポジトリ内ファイル参照の実在チェック
    const refRegex = /`((?:apps\/web\/|blender\/)[^`\s]+?\.(?:ts|js|mjs|py|glsl|yml|yaml|json|html|glb))`/g;
    const checked = new Set();
    for (const rm of content.matchAll(refRegex)) {
      const cleanRef = rm[1].split("#")[0].split(":")[0];
      const shouldSkip =
        cleanRef.includes("*") || cleanRef.includes("<") || cleanRef.includes("{") || checked.has(cleanRef);
      if (shouldSkip) {
        continue;
      }
      checked.add(cleanRef);
      const absTarget = path.join(REPO_ROOT, cleanRef);
      if (!fs.existsSync(absTarget)) {
        errors.push(`${fileName}: broken file reference "${cleanRef}"`);
      }
    }
  }

  if (errors.length > 0) {
    console.error(`[okf-lint] FAILED with ${errors.length} error(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `[okf-lint] OK: ${mdFiles.length} docs verified (active=${activeCount}, superseded=${supersededCount}, tags=${definedTags.size}, 0 broken links).`,
  );
}

main();
