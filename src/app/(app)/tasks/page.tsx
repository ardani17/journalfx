import { readFile } from "node:fs/promises";
import path from "node:path";
import { createElement } from "react";
import Script from "next/script";
import "./style.css";

export const metadata = { title: "Tugas / Jadwal — Atomic Habits" };

export default async function TasksPage() {
  const markup = await readFile(path.join(process.cwd(), "src", "app", "(app)", "tasks", "document.html"), "utf8");

  return (
    <>
      {createElement("atomic-tasks-page", {
        className: "atomic-tasks",
        dangerouslySetInnerHTML: { __html: markup },
      })}
      <Script src="/tasks-atomic/app.js" type="module" />
    </>
  );
}
