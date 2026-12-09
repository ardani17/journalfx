import { D, type Decimal } from "@/lib/money";
import { ApiError, parseUploadForm } from "@/lib/api";
import { instrumentSymbolSchema } from "@/lib/validation/trades";
import { readWorkbookSheets, type WorkbookRow } from "./mt5-workbook";

const POSITION_HEADERS = ["time", "position", "symbol", "type", "volume", "price", "sl", "tp", "time", "price", "commission", "swap", "profit"];
const DEAL_HEADERS = ["time", "deal", "symbol", "type", "direction", "volume", "price", "order", "commission", "fee", "swap", "profit", "balance", "comment"];
const SECTIONS = new Set(["positions", "orders", "deals", "open positions", "working orders", "results", "summary"]);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_REPORT_ROWS = 5_000;
const MAX_CASHFLOW_ROWS = 250;
export const MAX_CASHFLOW_COMMENT_CHARS = 300;
const IMPORT_TIMEOUT_MS = 55_000;
export const mt5RequestSignal = (req: Request) => AbortSignal.any([req.signal, AbortSignal.timeout(IMPORT_TIMEOUT_MS)]);
// ponytail: one app process in the supplied deployment; use shared admission before running replicas.
const globalForMt5 = globalThis as typeof globalThis & { mt5UploadingUsers?: Set<string> };
const uploadingUsers = globalForMt5.mt5UploadingUsers ??= new Set<string>();

export async function withMt5Upload<T>(userId: string, run: () => Promise<T>) {
  if (uploadingUsers.size >= 4 || uploadingUsers.has(userId)) {
    throw new ApiError(429, "Unggahan MT5 sedang sibuk. Coba lagi sebentar.");
  }
  uploadingUsers.add(userId);
  try {
    return await run();
  } finally {
    uploadingUsers.delete(userId);
  }
}

export function checkMt5Cancellation(signal?: AbortSignal) {
  if (signal?.aborted) throw new ApiError(408, "Unggahan MT5 terhenti. Laporan dapat diunggah ulang.");
}

interface Mt5Position {
  rowNumber: number;
  ticket: string;
  symbol: string;
  direction: "LONG" | "SHORT";
  lot: Decimal;
  openAt: Date;
  openPrice: Decimal;
  closeAt: Date;
  closePrice: Decimal;
  stopLoss: Decimal | null;
  takeProfit: Decimal | null;
  commission: Decimal;
  swap: Decimal;
  netPnl: Decimal;
}

interface Mt5Cashflow {
  rowNumber: number;
  dealId: string;
  type: "DEPOSIT" | "WITHDRAWAL";
  amount: Decimal;
  occurredAt: Date;
  comment: string;
}

function normalize(text = "") {
  return text.toLowerCase().replace(/[\s/]/g, "");
}

function decimal(text: string, scale: number, integerDigits: number) {
  let compact = text.replace(/\s/g, "");
  if (compact.includes(",") && compact.includes(".")) {
    compact = compact.lastIndexOf(",") > compact.lastIndexOf(".")
      ? compact.replace(/\./g, "").replace(",", ".") : compact.replace(/,/g, "");
  } else {
    compact = compact.replace(",", ".");
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(compact)) return null;
  const amount = D(compact);
  return amount.isFinite() && amount.decimalPlaces() <= scale && amount.abs().lt(`1e${integerDigits}`) ? amount : null;
}

function reportTime(text: string, date1904: boolean) {
  const parts = /^(\d{4})[.-](\d{2})[.-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?Z?$/.exec(text);
  if (parts) {
    const [year, month, day, hour, minute, second] = parts.slice(1).map((part) => Number(part ?? 0));
    const at = new Date(Date.UTC(year!, month! - 1, day!, hour!, minute!, second!));
    if (at.getUTCFullYear() === year && at.getUTCMonth() + 1 === month && at.getUTCDate() === day &&
        at.getUTCHours() === hour && at.getUTCMinutes() === minute && at.getUTCSeconds() === second) return at;
    return null;
  }
  // Excel may store the displayed MT5 timestamp as a serial date after resaving.
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const serial = Number(text);
  if (serial < (date1904 ? 0 : 61) || serial >= 2_958_466 - (date1904 ? 1462 : 0)) return null;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return new Date(epoch + Math.round(serial * 86400) * 1000);
}

function brokerTicket(text = "") {
  const ticket = text.replace(/^0+/, "");
  return /^\d{1,20}$/.test(ticket) ? ticket : null;
}

function parsePosition(cells: Map<string, string>, rowNumber: number, date1904: boolean): Mt5Position {
  const cell = (column: string) => cells.get(column) ?? "";
  const ticket = brokerTicket(cell("B"));
  const symbol = instrumentSymbolSchema.safeParse(cell("C"));
  const side = cell("D").toLowerCase();
  if (!ticket || !symbol.success || !["buy", "sell"].includes(side)) {
    throw new Error("Nomor posisi, simbol, atau arah transaksi tidak valid");
  }

  const lot = decimal(cell("E"), 8, 16);
  const openPrice = decimal(cell("F"), 6, 12);
  const closePrice = decimal(cell("J"), 6, 12);
  if (!lot?.gt(0) || !openPrice?.gt(0) || !closePrice?.gt(0)) {
    throw new Error("Volume atau harga posisi tertutup tidak valid");
  }
  const openAt = reportTime(cell("A"), date1904);
  const closeAt = reportTime(cell("I"), date1904);
  if (!openAt || !closeAt || closeAt < openAt) throw new Error("Waktu buka atau tutup tidak valid");

  const stopLoss = decimal(cell("G") || "0", 6, 12);
  const takeProfit = decimal(cell("H") || "0", 6, 12);
  if (!stopLoss?.gte(0) || !takeProfit?.gte(0)) throw new Error("SL atau TP tidak valid");

  const commission = decimal(cell("K") || "0", 2, 16);
  const swap = decimal(cell("L") || "0", 2, 16);
  const profit = decimal(cell("M"), 2, 16);
  if (!commission || !swap || !profit) throw new Error("Profit, komisi, atau swap tidak valid");
  const netPnl = profit.plus(commission).plus(swap);
  if (netPnl.abs().gte("1e16")) throw new Error("P&L di luar rentang yang didukung");

  return {
    rowNumber, ticket, symbol: symbol.data, direction: side === "buy" ? "LONG" : "SHORT", lot, openAt, openPrice, closeAt, closePrice,
    stopLoss: stopLoss.gt(0) ? stopLoss : null,
    takeProfit: takeProfit.gt(0) ? takeProfit : null,
    commission: commission.negated(), swap: swap.negated(), netPnl,
  };
}

function parseCashflow(row: WorkbookRow, date1904: boolean): Mt5Cashflow | null {
  if (normalize(row.cells.get("D")) !== "balance") return null;
  const comment = row.cells.get("N") ?? "";
  const marker = /^(dp|deposit|wd|withdrawal)\b/i.exec(comment)?.[1]?.toLowerCase();
  if (!marker) return null;
  const type = marker === "dp" || marker === "deposit" ? "DEPOSIT" : "WITHDRAWAL";
  const dealId = brokerTicket(row.cells.get("B"));
  const occurredAt = reportTime(row.cells.get("A") ?? "", date1904);
  const amount = decimal(row.cells.get("L") ?? "", 2, 16);
  if (!dealId || !occurredAt) throw new Error("Nomor deal atau waktu arus kas tidak valid");
  if (!amount || (type === "DEPOSIT" ? !amount.gt(0) : !amount.lt(0))) {
    throw new Error("Nominal atau tanda arus kas tidak valid");
  }
  return { rowNumber: row.number, dealId, type, amount, occurredAt, comment };
}

function parseDealFee(row: WorkbookRow, date1904: boolean): (Omit<Mt5Cashflow, "type"> & { type: "FEE"; symbol: string }) | null {
  const side = normalize(row.cells.get("D"));
  if (side !== "buy" && side !== "sell") return null;
  const amount = decimal(row.cells.get("J") ?? "0", 2, 16);
  if (!amount) throw new Error("Fee deal tidak valid");
  if (amount.isZero()) return null;
  const dealId = brokerTicket(row.cells.get("B"));
  const occurredAt = reportTime(row.cells.get("A") ?? "", date1904);
  if (!dealId || !occurredAt) throw new Error("Nomor deal atau waktu fee tidak valid");
  const rawSymbol = row.cells.get("C");
  const symbol = rawSymbol ? instrumentSymbolSchema.safeParse(rawSymbol) : null;
  if (symbol && !symbol.success) throw new Error("Simbol fee tidak valid");
  return {
    rowNumber: row.number, dealId, type: "FEE", amount, occurredAt,
    symbol: symbol?.data ?? "", comment: "Fee deal " + dealId,
  };
}

function reportSection(rows: WorkbookRow[], name: string, headers: string[]) {
  const marker = rows.findIndex((row) => row.cells.get("A")?.toLowerCase() === name);
  if (marker < 0) return null;
  const end = rows.findIndex((row, index) => index > marker && SECTIONS.has(row.cells.get("A")?.toLowerCase() ?? ""));
  const [header, ...data] = rows.slice(marker + 1, end < 0 ? undefined : end).filter((row) => row.cells.size > 0);
  const valid = header && headers.every((heading, index) => heading === normalize(header.cells.get(String.fromCharCode(65 + index))));
  return { marker, headerRow: header?.number ?? rows[marker]!.number, rows: valid ? data : null };
}

export async function parseMt5Report(bytes: Buffer, signal?: AbortSignal) {
  checkMt5Cancellation(signal);
  try {
    for await (const { rows, date1904 } of readWorkbookSheets(bytes, signal)) {
      checkMt5Cancellation(signal);
      const positionSection = reportSection(rows, "positions", POSITION_HEADERS);
      const dealSection = reportSection(rows, "deals", DEAL_HEADERS);
      if (!positionSection?.rows && !dealSection?.rows) continue;
      if (rows.length > MAX_REPORT_ROWS) throw new ApiError(400, "Laporan MT5 maksimal 5.000 baris. Ekspor rentang yang lebih pendek.");

      const firstSection = Math.min(positionSection?.marker ?? rows.length, dealSection?.marker ?? rows.length);
      const account = rows.slice(0, firstSection).find((row) => normalize(row.cells.get("A")) === "account:");
      const currency = [...account?.cells.values() ?? []]
        .map((value) => /\(([a-z]{3})\s*[,)]/i.exec(value)?.[1]?.toUpperCase())
        .find(Boolean);
      if (currency !== "USD" && currency !== "USC") {
        throw new ApiError(400, `Mata uang laporan MT5 ${currency ?? "tidak tercantum"}. Mata uang yang didukung adalah USD dan USC.`);
      }

      const positions: Mt5Position[] = [];
      const cashflows: Mt5Cashflow[] = [];
      const fees: NonNullable<ReturnType<typeof parseDealFee>>[] = [];
      const errors: string[] = [];
      if (positionSection && !positionSection.rows) errors.push("Baris " + positionSection.headerRow + " · Header Positions tidak dikenali");
      if (dealSection && !dealSection.rows) errors.push("Baris " + dealSection.headerRow + " · Header Deals tidak dikenali");
      for (const row of positionSection?.rows ?? []) {
        try {
          positions.push(parsePosition(row.cells, row.number, date1904));
        } catch (error) {
          errors.push(`Baris ${row.number} · ${error instanceof Error ? error.message : "Posisi tidak valid"}`);
        }
      }
      for (const row of dealSection?.rows ?? []) {
        try {
          const cashflow = parseCashflow(row, date1904);
          if (cashflow) cashflows.push(cashflow);
          const fee = parseDealFee(row, date1904);
          if (fee) fees.push(fee);
        } catch (error) {
          errors.push("Baris " + row.number + " · " + (error instanceof Error ? error.message : "Arus kas tidak valid"));
        }
      }
      if (cashflows.length > MAX_CASHFLOW_ROWS) throw new ApiError(400, "Maksimal 250 setoran atau penarikan per laporan. Ekspor rentang yang lebih pendek.");
      return { currency, positions, cashflows, fees, errors };
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    checkMt5Cancellation(signal);
    throw new ApiError(400, "File XLSX tidak bisa dibaca");
  }
  throw new ApiError(400, "Bagian Positions atau Deals pada laporan Trade History MT5 tidak ditemukan");
}

export type CashflowDecision = { dealId: string; ledgerId: string | null; feeToken?: string; included?: true };

function readCashflowDecisions(form: FormData): CashflowDecision[] | undefined {
  if (!form.has("cashflowDecisions")) return undefined;
  const invalid = () => new ApiError(400, "Pilihan rekonsiliasi arus kas tidak valid.");
  const [raw, ...extra] = form.getAll("cashflowDecisions");
  if (typeof raw !== "string" || extra.length) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_CASHFLOW_ROWS) throw invalid();
  const decisions: CashflowDecision[] = [];
  const seen = new Set<string>();
  for (const row of parsed) {
    if (!row || typeof row.dealId !== "string" || brokerTicket(row.dealId) !== row.dealId || seen.has(row.dealId) ||
        (row.ledgerId !== null && (typeof row.ledgerId !== "string" || !/^[a-z0-9]{1,64}$/i.test(row.ledgerId)))) {
      throw invalid();
    }
    if ((row.included !== undefined && row.included !== true) ||
        (row.feeToken !== undefined && (typeof row.feeToken !== "string" || !/^[a-f0-9]{64}$/.test(row.feeToken)))) throw invalid();
    seen.add(row.dealId);
    decisions.push({ dealId: row.dealId, ledgerId: row.ledgerId,
      ...(row.feeToken ? { feeToken: row.feeToken } : {}), ...(row.included ? { included: true } : {}) });
  }
  return decisions;
}

export async function readMt5Upload(req: Request, signal = mt5RequestSignal(req)) {
  checkMt5Cancellation(signal);
  const form = await parseUploadForm(req, signal);
  const file = form.get("file");
  const accountId = form.get("accountId");
  if (typeof accountId !== "string" || !accountId.trim()) throw new ApiError(400, "Pilih akun tujuan");
  if (!(file instanceof File) || file.size === 0 || !/\.xlsx$/i.test(file.name)) {
    throw new ApiError(400, "Pilih file laporan MT5 berformat XLSX");
  }
  if (file.size > MAX_UPLOAD_BYTES) throw new ApiError(400, "File maksimal 5 MB");
  const decisions = readCashflowDecisions(form);
  return { accountId: accountId.trim(), bytes: Buffer.from(await file.arrayBuffer()), ...(decisions ? { decisions } : {}) };
}
