import fs from "node:fs";
import path from "node:path";

/**
 * 仅追加的领域事件存储。内存模式用于测试/回放；
 * 传入 file 时每行一个 JSON 事件（JSONL），启动时重放以重建投影。
 */
export class EventStore {
  constructor({ file } = {}) {
    this.file = file ? path.resolve(file) : null;
    this.events = [];
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      if (fs.existsSync(this.file)) {
        const lines = fs.readFileSync(this.file, "utf8").split("\n");
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          this.events.push(JSON.parse(trimmed));
        }
      }
    }
  }

  append(event) {
    this.events.push(event);
    if (this.file) {
      fs.appendFileSync(this.file, `${JSON.stringify(event)}\n`, "utf8");
    }
    return event;
  }

  get size() {
    return this.events.length;
  }
}
