/**
 * topLevelJsonNumberSource returns the digits a client wrote for a top-level
 * JSON number, and nothing it cannot read exactly. The first case proves the
 * runtime (Node 24 in CI) gives the JSON.parse reviver its source text: without
 * it every JSON-number threshold would be refused.
 */
import { describe, expect, it } from "vitest";
import { topLevelJsonNumberSource } from "../jsonNumberSource";

const body = (json: string) => Buffer.from(json, "utf8");

describe("topLevelJsonNumberSource", () => {
  it.each([
    ["9007199254740993", 9007199254740992],
    ["0.0099999999999999999", 0.01],
    ["12.50", 12.5],
    ["1.5e2", 150],
  ])("returns %s as written, not the parsed %s", (digits, parsed) => {
    expect(topLevelJsonNumberSource(body(`{"a":true,"t":${digits}}`), "t", parsed)).toBe(digits);
  });

  it("reads only the top-level field, never a nested one of the same name", () => {
    expect(topLevelJsonNumberSource(body('{"n":{"t":1.25},"t":7}'), "t", 7)).toBe("7");
    expect(topLevelJsonNumberSource(body('{"n":{"t":1.25}}'), "t", 1.25)).toBeUndefined();
  });

  it("strips a UTF-8 byte order mark as the body parser does", () => {
    expect(topLevelJsonNumberSource(Buffer.from('﻿{"t":3.10}', "utf8"), "t", 3.1)).toBe("3.10");
  });

  it.each([
    ["no raw body", undefined, 1],
    ["a string field", body('{"t":"1.00"}'), 1],
    ["a token that disagrees with the parsed body", body('{"t":2}'), 1],
    ["a body that is not UTF-8", Buffer.from('{"t":1}', "utf16le"), 1],
  ])("returns undefined for %s", (_label, raw, parsed) => {
    expect(topLevelJsonNumberSource(raw, "t", parsed)).toBeUndefined();
  });
});
