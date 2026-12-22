// The words shown on the next tab after a save. `closed` is closeSavedTab's result.
// Returns null when there is nothing worth saying (the tab moved on or vanished).
export function toastFor(status, closed, record) {
  if (status !== "saved" && status !== "exists") return null;
  if (closed !== "closed" && closed !== "pinned") return null;
  const what = status === "saved" ? "Saved" : "Already saved";
  const tab = closed === "closed" ? "tab closed" : "pinned tab kept open";
  const filed = [record?.category, record?.subcategory].filter(Boolean).join(" · ");
  const detail = [record?.name, filed].filter(Boolean).join(" — ");
  return { title: `${what} · ${tab}`, detail };
}
