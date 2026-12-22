import { PRODUCT_NAME } from "../lib/config.js";
import { signIn, api, accountEmail } from "./google.js";

const $ = (id) => document.getElementById(id);
$("redirect").textContent = chrome.identity.getRedirectURL();
const NAME = `${PRODUCT_NAME} library (connection test)`;

async function step(label, fn) {
  const li = document.createElement("li");
  li.textContent = `${label} … `;
  $("log").append(li);
  try {
    const out = await fn();
    li.className = "ok";
    li.textContent = `${label}: passed${out ? ` (${out})` : ""}`;
    return true;
  } catch (e) {
    li.className = "bad";
    li.textContent = `${label}: FAILED — ${e.message}`;
    return false;
  }
}

$("run").addEventListener("click", async () => {
  $("log").replaceChildren();
  let token, sheetId, email;
  const stamp = new Date().toISOString();
  const files = () => api(token, `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name = '${NAME}' and trashed = false`)}&fields=files(id,name)`);
  const steps = [
    ["1. Sign in to Google", async () => { const r = await signIn(); token = r.token; return `token lasts ${Math.round(r.expiresIn / 60)} min`; }],
    ["2. Look for an existing test sheet", async () => { const r = await files(); sheetId = r.files[0]?.id; return sheetId ? "found one from an earlier run" : "none yet"; }],
    ["3. Create the sheet if there is none", async () => {
      if (sheetId) return "skipped, already exists";
      const r = await api(token, "https://sheets.googleapis.com/v4/spreadsheets", { method: "POST", body: JSON.stringify({ properties: { title: NAME } }) });
      sheetId = r.spreadsheetId;
      return "created";
    }],
    ["4. Write a row", async () => {
      await api(token, `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/A1:append?valueInputOption=RAW`, { method: "POST", body: JSON.stringify({ values: [["connection test", stamp]] }) });
    }],
    ["5. Read the row back", async () => {
      const r = await api(token, `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/A:B`);
      if (!r.values?.some((row) => row[1] === stamp)) throw new Error("row not found");
      return `${r.values.length} row(s) in the sheet`;
    }],
    ["6. Find the sheet again by name (what a second device does)", async () => { const r = await files(); if (!r.files.some((f) => f.id === sheetId)) throw new Error("not listed"); }],
    ["7. Read which account is connected", async () => { email = await accountEmail(token); return email; }],
    ["8. Renew the sign-in without a prompt", async () => { const r = await signIn({ silent: true, hint: email }); return `token lasts ${Math.round(r.expiresIn / 60)} min`; }],
  ];
  for (const [label, fn] of steps) if (!(await step(label, fn))) break;
});
