import crypto from "node:crypto";

/** 稳定的规范化 JSON（对象键排序），用于配置哈希与回放比对。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function sha256Short(value) {
  return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 12);
}

export function sha256(value) {
  return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}
