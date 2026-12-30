import assert from "node:assert/strict";
import { test } from "node:test";
import { pickCompany, pickPerson } from "./match";

const kk = { id: "a", name: "株式会社さくら", domain: "a.example" };

test("a company written without its legal form is the same one", () => {
  assert.equal(pickCompany([kk], { name: "さくら", domain: null }), kk);
  assert.equal(pickCompany([kk], { name: "(株)さくら", domain: "a.example" }), kk);
  const bare = { id: "b", name: "さくら", domain: null };
  assert.equal(pickCompany([bare], { name: "さくら株式会社", domain: "a.example" }), bare);
});

test("another domain, another legal form or several candidates match no company", () => {
  assert.equal(pickCompany([kk], { name: "合同会社さくら", domain: "b.example" }), null);
  assert.equal(pickCompany([kk], { name: "さくら", domain: "b.example" }), null);
  assert.equal(pickCompany([kk], { name: "合同会社さくら", domain: null }), null);
  const gk = { id: "c", name: "合同会社さくら", domain: "b.example" };
  assert.equal(pickCompany([kk, gk], { name: "さくら", domain: null }), null);
  assert.equal(pickCompany([kk, gk], { name: "㈱さくら", domain: null }), kk);
});

test("a person without an email is the only one of that name, unless the phone differs", () => {
  const ichiro = { id: "1", phone: "090-1111-2222" };
  assert.equal(pickPerson([ichiro], {}), ichiro);
  assert.equal(pickPerson([ichiro], { phone: "+81 90 1111 2222" }), ichiro);
  assert.equal(pickPerson([ichiro], { phone: "090-3333-4444" }), null);
  assert.equal(pickPerson([], {}), null);
});

test("two people of one name are told apart by phone, or not matched", () => {
  const first = { id: "1", phone: "090-1111-2222" };
  const second = { id: "2", phone: "０９０－３３３３－４４４４" };
  assert.equal(pickPerson([first, second], { phone: "090-3333-4444" }), second);
  assert.equal(pickPerson([first, second], { phone: "090-5555-6666" }), null);
  assert.equal(pickPerson([first, second], {}), null);
  assert.equal(pickPerson([first, { id: "3", phone: null }], { phone: "090-5555-6666" }), null);
});
