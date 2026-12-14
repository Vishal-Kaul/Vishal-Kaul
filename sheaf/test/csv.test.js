import test from "node:test";
import assert from "node:assert/strict";
import { toCsv, parseCsv, sniffDelimiter, detectUrlColumn, CSV_HEADER } from "../lib/csv.js";
import { newRecord } from "../lib/records.js";

test("CSV round-trip with comma, quote and newline in a name", () => {
  const r = newRecord({ url: "https://a.com/x", name: 'Say "hi", world\nline2', category: "Blog", subcategory: "Design", categorySource: "rules" }, Date.UTC(2026, 10, 24));
  const text = toCsv([r]);
  const rows = parseCsv(text);
  assert.equal(rows[0].join(","), CSV_HEADER);
  const at = "2026-11-24T00:00:00.000Z";
  assert.deepEqual(rows[1], ['Say "hi", world\nline2', "https://a.com/x", "Blog", "Design", "1", at, "rules", at, at]);
});

test("parseCsv handles CRLF, BOM and trailing newline", () => {
  assert.deepEqual(parseCsv("﻿a,b\r\n1,\"2,3\"\r\n"), [["a", "b"], ["1", "2,3"]]);
});

test("detectUrlColumn on a Google-Sheet-style CSV", () => {
  const rows = parseCsv("Title,Link,Notes\nA,https://a.com,hello\nB,https://b.com/x,https://not-counted-less.com\nC,,\n");
  assert.equal(detectUrlColumn(rows), 1);
});

test("detectUrlColumn returns -1 when no URLs", () => {
  assert.equal(detectUrlColumn([["a", "b"], ["c", "d"]]), -1);
});

test("the export header carries every field a record has", () => {
  assert.equal(CSV_HEADER, "name,url,category,subcategory,visits,saved_at,category_source,last_visited_at,updated_at");
});

test("sniffDelimiter picks comma, semicolon or tab from the first line, ignoring quoted text", () => {
  assert.equal(sniffDelimiter("a,b,c\n1,2,3"), ",");
  assert.equal(sniffDelimiter("a;b;c\n1;2;3"), ";");
  assert.equal(sniffDelimiter("a\tb\tc\n1\t2\t3"), "\t");
  assert.equal(sniffDelimiter('"a,b,c,d";x;y\n'), ";");
  assert.equal(sniffDelimiter("\n\nname;url\n"), ";");
  assert.equal(sniffDelimiter("just one column\n"), ",");
});

test("parseCsv splits on the sniffed delimiter", () => {
  assert.deepEqual(parseCsv('name;url\r\n"A;B";https://a.com\r\n'), [["name", "url"], ["A;B", "https://a.com"]]);
  assert.deepEqual(parseCsv("name\turl\nA, Inc\thttps://a.com\n"), [["name", "url"], ["A, Inc", "https://a.com"]]);
});

test("detectUrlColumn falls back to bare domains only when no column has full links", () => {
  assert.equal(detectUrlColumn([["Node.js", "https://nodejs.org"], ["Vue.js", "https://vuejs.org"]]), 1);
  assert.equal(detectUrlColumn([["Figma", "figma.com"], ["Linear", "www.linear.app/features"]]), 1);
});
