import defaultAssetsYamlRaw from "../../public/config/assets.yml?raw";

/**
 * ビルド時およびテスト実行時に `public/config/assets.yml` を単一の信頼できる情報源 (SSOT) として読み込む。
 * Why not 540行の YAML 文字列を TypeScript へ手動複製しないか:
 * `public/config/assets.yml` と二重管理すると設定ドリフトとバンドル肥大化を引き起こすため。
 */
export const DEFAULT_ASSETS_YAML: string = defaultAssetsYamlRaw;
