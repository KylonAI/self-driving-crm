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

test("one phone number is recognised however it is written, and only as a whole", () => {
  const same = (a: string, b: string) => {
    const row = { id: "1", phone: a };
    const other = { id: "2", phone: b };
    const one = pickPerson([row], { phone: b }) === row;
    assert.equal(pickPerson([other], { phone: a }) === other, one, `${a} and ${b} compare the same both ways`);
    return one;
  };
  for (const [a, b] of [
    ["090-1111-2222", "+81 90 1111 2222"],
    ["０９０－１１１１－２２２２", "+81 (0)90-1111-2222"],
    ["09011112222", "0081 90 1111 2222"],
    ["(415) 555-0202", "+1 415-555-0202"],
    ["1-415-555-0202", "415.555.0202"],
    ["1-415-555-0202", "+1 415 555 0202"],
    ["9123 4567", "+65 9123 4567"],
  ]) assert.ok(same(a, b), `${a} is ${b}`);
  for (const [a, b] of [
    ["090-1111-2222", "080-1111-2222"],
    ["+81 90 1111 2222", "080-1111-2222"],
    ["+81 90 1111 2222", "+81 80 1111 2222"],
    ["212-555-0202", "415-555-0202"],
    ["+1 901 111 2222", "090-1111-2222"],
    ["+65 9123 4567", "+852 9123 4567"],
    ["+81 3 1111 2222", "1111-2222"],
  ]) assert.ok(!same(a, b), `${a} is not ${b}`);
});

test("a task goes to the person with that number, never to a namesake with the same last eight digits", () => {
  const first = { id: "1", phone: "090-1111-2222" };
  const second = { id: "2", phone: "080-1111-2222" };
  assert.equal(pickPerson([first], { phone: "080-1111-2222" }), null);
  assert.equal(pickPerson([first, second], { phone: "+81 80-1111-2222" }), second);
});
