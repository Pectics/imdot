import test from "node:test";
import assert from "node:assert/strict";
import { consent } from "../dist/oauth/page.js";

test("pairing uses neutral colors in both themes and a script-free same-origin form", () => {
  const page = consent("sample", false, false);
  const colors = page.match(/#[a-f0-9]{3,6}\b/gi);
  assert.match(page, /prefers-color-scheme:\s*dark/);
  assert.ok(colors.length > 0);
  for (const hex of colors) assert.match(hex, /^#([0-9a-f]{1,2})\1\1$/i);
  assert.doesNotMatch(page, /<script|https?:\/\/|免打扰|role="alert"|aria-invalid=|value="rotate"/);
  assert.match(page, /action="\/oauth\/consent" method="post"/);
  assert.match(page, /name="nonce" value="sample"/);
  assert.match(page, /name="pair" required autocomplete="one-time-code"/);
  assert.match(page, /value="deny" formnovalidate/);
});

test("a pairing error is announced beside the field without losing the selected duration", () => {
  const page = consent("sample", true, true, "rotate", true);
  assert.match(page, /aria-describedby="pair-help pair-error" aria-invalid="true"/);
  assert.match(page, /id="pair-error" role="alert">配对码无效/);
  assert.match(page, /value="rotate" selected/);
  assert.match(page, /订阅通知中心.*管理会话免打扰.*强制邮件规则由所有者独立管理/);
});
