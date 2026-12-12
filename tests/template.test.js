import test from "node:test";
import assert from "node:assert/strict";
import { personalize, validatePlaceholders, isValidEmail, textToHtml } from "../lib/template.js";

const headers = ["Email", "Name", "Statement", "Amount"];
const data = {
  Email: "person@example.com",
  Name: "A & B <Team>",
  Statement: "First line\nSecond <line>",
  Amount: "$1,250.00",
};

test("personalizes subject, HTML, and text independently", () => {
  const result = personalize({
    subject: "Hello {{Name}} — {{Amount}}",
    html: "<p>Hi {{Name}}</p><p>{{Statement}}</p>",
    text: "Hi {{Name}}\n{{Statement}}",
  }, data, headers);
  assert.equal(result.subject, "Hello A & B <Team> — $1,250.00");
  assert.equal(result.html, "<p>Hi A &amp; B &lt;Team&gt;</p><p>First line<br>Second &lt;line&gt;</p>");
  assert.equal(result.text, "Hi A & B <Team>\nFirst line\nSecond <line>");
});

test("matches placeholders case-insensitively and tolerates spaces", () => {
  const result = personalize({ subject: "{{ name }}", html: "{{EMAIL}}", text: "{{statement}}" }, data, headers);
  assert.deepEqual(result, {
    subject: "A & B <Team>",
    html: "person@example.com",
    text: "First line\nSecond <line>",
  });
});

test("removes newlines from personalized subjects", () => {
  const result = personalize({ subject: "A {{Statement}} B", html: "x", text: "x" }, data, headers);
  assert.equal(result.subject, "A First line Second <line> B");
});

test("detects unknown placeholders across all template parts", () => {
  assert.deepEqual(validatePlaceholders({ subject: "{{Missing}}", html: "{{Name}}", text: "{{Other}}" }, headers), ["Missing", "Other"]);
  assert.deepEqual(validatePlaceholders({ subject: "{{Name}}", html: "{{Amount}}", text: "" }, headers), []);
});

test("escapes HTML in manually entered plain text", () => {
  assert.equal(textToHtml("<b>A & B</b>\nNext"), "&lt;b&gt;A &amp; B&lt;/b&gt;<br>Next");
});

test("accepts common email forms and rejects header injection or malformed values", () => {
  for (const email of ["a@example.com", "first.last+tag@example.co.uk", "a@localhost"]) {
    assert.equal(isValidEmail(email), true, email);
  }
  for (const email of ["", "a", "a@@example.com", "a@example.com\nBcc:other@example.com", "Name <a@example.com>", "a@example..com", "@example.com"]) {
    assert.equal(isValidEmail(email), false, email);
  }
});
