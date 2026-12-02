"use client";

import { useState } from "react";
import { Download, Search, Table2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { Table, TBody, TD, THead, TH, TR } from "@/components/ui/table";
import { fmtNum } from "@/lib/money";
import type { GoalResult, GoalTrade } from "@/lib/finance/goal-compounding";
import type { GoalCurrency } from "./goal-results";

const views = [["trade", "Per Trade"], ["month", "Rekap Bulanan"]] as const;
const filters = [["all", "Semua"], ["win", "Win"], ["loss", "Loss"], ["wd", "WD"]] as const;
type View = typeof views[number][0];
type Filter = typeof filters[number][0];
const pageSize = 40;
const count = (value: number) => fmtNum(value, 0);

const tradeColumns = ["Trade", "Hasil", "Risiko", "PnL bersih", "Biaya", "WD", "Saldo akun", "Saldo + WD", "Drawdown"];
const monthColumns = ["Bulan", "Trade", "Win / Loss", "PnL bersih", "Biaya", "WD", "Saldo akun", "Saldo + WD"];
const csvColumns = ["Trade", "Hari trading", "Bulan", "Hasil", "Risiko (%)", "Risiko dikurangi", "PnL bersih", "Biaya", "WD", "Akumulasi WD", "Saldo akun", "Saldo + WD", "Drawdown (%)", "Mata uang"];

function exportTrades(rows: GoalTrade[], currency: GoalCurrency, factor: number) {
  const amount = (value: number) => (value * factor).toFixed(2);
  const lines = rows.map((row) => [
    row.trade, row.day, row.month, row.win ? "WIN" : "LOSS", row.risk.toFixed(2), row.throttled ? "YA" : "TIDAK",
    amount(row.net), amount(row.fee), amount(row.withdrawal), amount(row.withdrawn), amount(row.balance),
    amount(row.balance + row.withdrawn), row.drawdown.toFixed(2), currency,
  ].join(","));
  const file = new Blob(["\uFEFF", [csvColumns.join(","), ...lines].join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = `simulasi-compounding-${currency.toLowerCase()}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function matches(row: GoalTrade, filter: Filter) {
  return filter === "all" || (filter === "wd" ? row.withdrawal > 0 : row.win === (filter === "win"));
}

export function GoalHistory({ result, currency, factor, money }: {
  result: GoalResult; currency: GoalCurrency; factor: number; money: (value: number) => string;
}) {
  const [view, setView] = useState<View>("trade");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const isTrade = view === "trade";
  const needle = query.trim().toLowerCase().replace(/^(?:#|bulan\s*|bln\s*)/, "");
  const finds = (value: number) => String(value).includes(needle);
  const tradeRows = isTrade ? result.rows.filter((row) => matches(row, filter) && finds(row.trade)) : [];
  const monthRows = isTrade ? [] : result.months.filter((row) => finds(row.month));
  const total = isTrade ? tradeRows.length : monthRows.length;
  const last = Math.max(0, Math.ceil(total / pageSize) - 1);
  const current = Math.min(page, last);
  const from = current * pageSize;
  const end = from + pageSize;
  const headings = isTrade ? tradeColumns : monthColumns;

  return <section className="min-w-0 overflow-hidden rounded-2xl border border-[#1e2634] bg-[#11161f] shadow-lg" aria-labelledby="goal-history-title">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1e2634] p-4">
      <div>
        <h2 id="goal-history-title" className="flex items-center gap-2 text-sm font-semibold text-white"><Table2 className="size-4 text-cyan-400" aria-hidden /> Riwayat perjalanan menuju target</h2>
        <p className="mt-0.5 text-xs text-slate-400" aria-live="polite">{count(total)} baris data · Jalur utama</p>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <div className="flex rounded-lg border border-[#1e2634] bg-[#090c10] p-0.5" role="group" aria-label="Tampilan riwayat">
          {views.map(([value, label]) => <Button key={value} size="sm" variant="ghost" aria-pressed={view === value}
            className={`h-6 px-2 ${view === value ? "bg-cyan-500/20 text-cyan-300" : "text-slate-400"}`}
            onClick={() => { setView(value); setPage(0); setQuery(""); }}>{label}</Button>)}
        </div>
        {isTrade ? <div className="flex rounded-lg border border-[#1e2634] bg-[#090c10] p-0.5" role="group" aria-label="Filter hasil trade">
          {filters.map(([value, label]) => <Button key={value} size="sm" variant="ghost" aria-pressed={filter === value}
            className={`h-6 px-2 ${filter === value ? "bg-slate-800 text-white" : "text-slate-400"}`}
            onClick={() => { setFilter(value); setPage(0); }}>{label}</Button>)}
        </div> : null}
        <div className="relative w-28">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-slate-400" aria-hidden />
          <Input type="search" className="h-7 border-[#1e2634] bg-[#161d29] pr-1 pl-6 text-xs" value={query}
            aria-label={isTrade ? "Cari nomor trade" : "Cari bulan"} placeholder={isTrade ? "Cari # trade" : "Cari bulan"}
            onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
        </div>
        <Button size="sm" variant="outline" className="h-7 border-emerald-500/30 bg-emerald-500/10 px-2 text-emerald-300"
          aria-label="Ekspor semua trade ke CSV" disabled={!result.rows.length} onClick={() => exportTrades(result.rows, currency, factor)}>
          <Download className="size-3.5" aria-hidden /> CSV
        </Button>
      </div>
    </div>

    <div className="max-h-[420px] overflow-auto">
      <Table aria-label={isTrade ? "Riwayat per trade" : "Rekap bulanan"} className="whitespace-nowrap">
        <THead className="sticky top-0 z-10 bg-[#090c10]">
          <TR>{headings.map((heading) => <TH key={heading} className="px-3 py-2 text-[11px] text-slate-400">{heading}</TH>)}</TR>
        </THead>
        <TBody className="font-mono text-xs">
          {!total ? <TR><TD colSpan={headings.length} className="p-5 text-center font-sans text-slate-400">{result.rows.length ? "Tidak ada hasil yang cocok." : "Simulasi selesai tanpa trade."}</TD></TR> : null}
          {tradeRows.slice(from, end).map((row) => <TR key={row.trade}>
            <TD className="px-3">#{count(row.trade)}<span className="ml-1.5 text-[10px] text-slate-400">Bln {count(row.month)}</span></TD>
            <TD className={row.win ? "px-3 text-emerald-300" : "px-3 text-rose-300"}>{row.win ? "Win" : "Loss"}</TD>
            <TD className={row.throttled ? "px-3 text-purple-300" : "px-3"}>{fmtNum(row.risk, 2)}%{row.throttled ? " ↓" : ""}</TD>
            <Profit value={row.net} money={money} />
            <TD className="px-3 text-slate-400">{money(row.fee)}</TD>
            <TD className="px-3 text-amber-300">{row.withdrawal > 0 ? money(row.withdrawal) : "—"}</TD>
            <TD className="px-3">{money(row.balance)}</TD><TD className="px-3">{money(row.balance + row.withdrawn)}</TD>
            <TD className="px-3 text-rose-300">{fmtNum(row.drawdown, 2)}%</TD>
          </TR>)}
          {monthRows.slice(from, end).map((row) => <TR key={row.month}>
            <TD className="px-3">{count(row.month)}</TD><TD className="px-3">{count(row.trades)}</TD>
            <TD className="px-3">{count(row.wins)} W / {count(row.trades - row.wins)} L</TD>
            <Profit value={row.net} money={money} />
            <TD className="px-3 text-slate-400">{money(row.fees)}</TD>
            <TD className="px-3 text-amber-300">{row.withdrawal > 0 ? money(row.withdrawal) : "—"}</TD>
            <TD className="px-3">{money(row.balance)}</TD><TD className="px-3">{money(row.balance + row.withdrawn)}</TD>
          </TR>)}
        </TBody>
      </Table>
    </div>
    {last > 0 ? <nav className="flex flex-wrap items-center justify-between gap-2 border-t border-[#1e2634] p-3" aria-label="Paginasi riwayat">
      <span className="text-xs text-slate-400">{count(from + 1)}–{count(Math.min(total, end))} dari {count(total)}</span>
      <div className="flex gap-1.5">
        <Button size="sm" variant="ghost" disabled={current === 0} onClick={() => setPage(current - 1)}>Sebelumnya</Button>
        <Button size="sm" variant="ghost" disabled={current === last} onClick={() => setPage(current + 1)}>Berikutnya</Button>
      </div>
    </nav> : null}
  </section>;
}

function Profit({ value, money }: { value: number; money: (value: number) => string }) {
  return <TD className={value >= 0 ? "px-3 text-emerald-300" : "px-3 text-rose-300"}>{value > 0 ? "+" : ""}{money(value)}</TD>;
}
