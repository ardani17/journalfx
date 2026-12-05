import Link from "next/link";
import { cn } from "@/lib/utils";

export type FinanceTabKey = "expenses" | "debts" | "cashflow";

const ITEMS: { key: FinanceTabKey; label: string; href: string }[] = [
  { key: "expenses", label: "Kebutuhan Bulanan", href: "/expenses" },
  { key: "debts", label: "Hutang", href: "/debts" },
  { key: "cashflow", label: "Arus Kas", href: "/finance/cashflow" },
];

export function FinanceTabs({ current }: { current: FinanceTabKey }) {
  return (
    <nav
      aria-label="Tab keuangan"
      className="inline-flex max-w-full gap-1 overflow-x-auto rounded-xl border border-line bg-panel-2 p-1"
    >
      {ITEMS.map((item) => {
        const active = item.key === current;
        if (active) {
          return (
            <span
              key={item.key}
              aria-current="page"
              className={cn(
                "whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold sm:px-3.5",
                item.key === "expenses" ? "bg-indigo-soft text-white" : "bg-primary text-[#06281a]",
              )}
            >
              {item.label}
            </span>
          );
        }
        return (
          <Link
            key={item.key}
            href={item.href}
            className="whitespace-nowrap rounded-lg px-3 py-1.5 text-xs text-muted transition-colors hover:text-ink sm:px-3.5"
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
