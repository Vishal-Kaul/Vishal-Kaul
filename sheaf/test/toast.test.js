import test from "node:test";
import assert from "node:assert/strict";
import { toastFor } from "../lib/toast.js";

const rec = { name: "Rauno Freiberg", category: "Portfolio", subcategory: "Designer" };

test("toastFor says what happened to the page and to the tab", () => {
  assert.deepEqual(toastFor("saved", "closed", rec), { title: "Saved · tab closed", detail: "Rauno Freiberg — Portfolio · Designer" });
  assert.deepEqual(toastFor("exists", "closed", rec), { title: "Already saved · tab closed", detail: "Rauno Freiberg — Portfolio · Designer" });
  assert.equal(toastFor("saved", "pinned", rec).title, "Saved · pinned tab kept open");
  assert.equal(toastFor("saved", "closed", { name: "X", category: "Other" }).detail, "X — Other");
});

test("toastFor stays quiet when nothing was saved or the tab moved on", () => {
  assert.equal(toastFor("unsaveable", "closed", rec), null);
  assert.equal(toastFor("saved", "moved", rec), null);
  assert.equal(toastFor("saved", "gone", rec), null);
});
