'use strict';

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?:api[_\s-]?key|x-token|access[_\s-]?token|refresh[_\s-]?token|token|secret|password|密码|验证码|otp|私钥)\s*[:：=]\s*\S{4,}/gi,
  /\b\d{16,19}\b/g
];

function containsSensitiveData(text) {
  const s = String(text || '');
  return SENSITIVE_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

function redactSensitiveData(text) {
  let out = String(text || '');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]');
  out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED_TOKEN]');
  out = out.replace(/((?:api[_\s-]?key|x-token|access[_\s-]?token|refresh[_\s-]?token|token|secret|password|密码|验证码|otp|私钥)\s*[:：=]\s*)\S+/gi, '$1[REDACTED]');
  out = out.replace(/\b\d{16,19}\b/g, '[REDACTED_NUMBER]');
  return out;
}

module.exports = { containsSensitiveData, redactSensitiveData };
