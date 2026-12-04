// 领域错误：携带机器可读 code 与结构化 details，CLI/HTTP/测试均可判断。

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export function assert(condition, code, message, details) {
  if (!condition) throw new DomainError(code, message, details);
}
