/**
 * Invoice Extraction Tool
 *
 * Extracts machine-readable text from invoice PDFs with pdfjs-dist, then uses
 * the agent's structured LLM query path to return normalized JSON.
 */

import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { LLMQueryRequest, LLMQueryResult } from './llm-tool.ts';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export interface InvoiceExtractArgs {
  pdfPath: string;
}

export interface InvoiceBatchExtractArgs {
  pdfPaths: string[];
}

export interface InvoiceExportArgs {
  resultsJson: string;
  outputPath?: string;
}

export interface InvoiceToolOptions {
  sessionPath: string;
  getQueryFn: () => ((request: LLMQueryRequest) => Promise<LLMQueryResult>) | undefined;
}

export interface InvoiceItem {
  name: string | null;
  quantity: number | null;
  unit_price: number | null;
  amount: number | null;
  tax_rate: number | null;
  tax_amount: number | null;
}

export interface InvoiceValidationData {
  amount_check_passed: boolean | null;
  amount_check_message: string | null;
}

export interface InvoiceResultData {
  invoice_type: string | null;
  invoice_code: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  validation: InvoiceValidationData;
  seller: {
    name: string | null;
    tax_id: string | null;
  };
  buyer: {
    name: string | null;
    tax_id: string | null;
  };
  items: InvoiceItem[];
  total_amount_excluding_tax: number | null;
  total_tax: number | null;
  total_amount_including_tax: number | null;
}

export interface BatchInvoiceResultData extends InvoiceResultData {
  source_file: string;
  extraction_error: string | null;
}

type InvoiceExtractionOutcome =
  | { ok: true; data: InvoiceResultData; sourceFile: string }
  | { ok: false; error: string; sourceFile: string };

type NormalizedExportInvoice = InvoiceResultData & {
  source_file: string | null;
  extraction_error: string | null;
};

type InvoiceExportPayload = {
  invoices: NormalizedExportInvoice[];
  invoiceRows: Array<Record<string, string | number | boolean | null>>;
  itemRows: Array<Record<string, string | number | boolean | null>>;
};

const InvoiceItemSchema = {
  type: 'object',
  properties: {
    name: { type: ['string', 'null'] },
    quantity: { type: ['number', 'null'] },
    unit_price: { type: ['number', 'null'] },
    amount: { type: ['number', 'null'] },
    tax_rate: { type: ['number', 'null'] },
    tax_amount: { type: ['number', 'null'] },
  },
  required: ['name', 'quantity', 'unit_price', 'amount', 'tax_rate', 'tax_amount'],
  additionalProperties: false,
} as const;

const InvoiceOutputSchema = {
  type: 'object',
  properties: {
    invoice_type: { type: ['string', 'null'] },
    invoice_code: { type: ['string', 'null'] },
    invoice_number: { type: ['string', 'null'] },
    invoice_date: { type: ['string', 'null'] },
    validation: {
      type: 'object',
      properties: {
        amount_check_passed: { type: ['boolean', 'null'] },
        amount_check_message: { type: ['string', 'null'] },
      },
      required: ['amount_check_passed', 'amount_check_message'],
      additionalProperties: false,
    },
    seller: {
      type: 'object',
      properties: {
        name: { type: ['string', 'null'] },
        tax_id: { type: ['string', 'null'] },
      },
      required: ['name', 'tax_id'],
      additionalProperties: false,
    },
    buyer: {
      type: 'object',
      properties: {
        name: { type: ['string', 'null'] },
        tax_id: { type: ['string', 'null'] },
      },
      required: ['name', 'tax_id'],
      additionalProperties: false,
    },
    items: {
      type: 'array',
      items: InvoiceItemSchema,
    },
    total_amount_excluding_tax: { type: ['number', 'null'] },
    total_tax: { type: ['number', 'null'] },
    total_amount_including_tax: { type: ['number', 'null'] },
  },
  required: [
    'invoice_type',
    'invoice_code',
    'invoice_number',
    'invoice_date',
    'validation',
    'seller',
    'buyer',
    'items',
    'total_amount_excluding_tax',
    'total_tax',
    'total_amount_including_tax',
  ],
  additionalProperties: false,
} as const;

function buildEmptyInvoiceResult(): InvoiceResultData {
  return {
    invoice_type: null,
    invoice_code: null,
    invoice_number: null,
    invoice_date: null,
    validation: {
      amount_check_passed: null,
      amount_check_message: null,
    },
    seller: {
      name: null,
      tax_id: null,
    },
    buyer: {
      name: null,
      tax_id: null,
    },
    items: [],
    total_amount_excluding_tax: null,
    total_tax: null,
    total_amount_including_tax: null,
  };
}

function errorResponse(message: string): ToolResult {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

function resolvePdfPath(pdfPath: string, sessionPath: string): string {
  const expandedPath = pdfPath.replaceAll('{{SESSION_PATH}}', sessionPath);

  if (path.isAbsolute(expandedPath)) {
    return path.normalize(expandedPath);
  }

  return path.resolve(sessionPath, expandedPath);
}

function stripMarkdownFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) {
    return trimmed;
  }

  return trimmed
    .replace(/^```[a-zA-Z0-9_-]*\s*/, '')
    .replace(/\s*```$/, '')
    .trim();
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function isDigits(value: string): boolean {
  return /^\d+$/.test(value);
}

function normalizeInvoiceIdentifiers(data: InvoiceResultData): InvoiceResultData {
  const invoiceCode = data.invoice_code;
  const invoiceNumber = data.invoice_number;

  if (invoiceCode === null && invoiceNumber && isDigits(invoiceNumber) && invoiceNumber.length === 20) {
    return {
      ...data,
      invoice_code: invoiceNumber.slice(0, 12),
      invoice_number: invoiceNumber.slice(12),
    };
  }

  return data;
}

function inferInvoiceType(data: InvoiceResultData, raw: any): InvoiceResultData {
  if (data.invoice_type) return data;

  const fallback = toNullableString(raw?.invoice_type)
    ?? toNullableString(raw?.title)
    ?? toNullableString(raw?.invoice_title);

  if (fallback) {
    return { ...data, invoice_type: fallback };
  }

  return data;
}

function inferItemTaxRate(item: InvoiceItem): InvoiceItem {
  if (item.tax_rate !== null) return item;
  if (typeof item.amount === 'number' && item.amount !== 0 && typeof item.tax_amount === 'number') {
    return {
      ...item,
      tax_rate: roundMoney(item.tax_amount / item.amount),
    };
  }
  return item;
}

function applyItemInference(data: InvoiceResultData): InvoiceResultData {
  return {
    ...data,
    items: data.items.map(inferItemTaxRate),
  };
}

function applyValidation(data: InvoiceResultData): InvoiceResultData {
  const excluding = data.total_amount_excluding_tax;
  const tax = data.total_tax;
  const including = data.total_amount_including_tax;

  if (typeof excluding === 'number' && typeof tax === 'number' && typeof including === 'number') {
    const expected = roundMoney(excluding + tax);
    const actual = roundMoney(including);
    return {
      ...data,
      validation: {
        amount_check_passed: expected === actual,
        amount_check_message: expected === actual
          ? 'total_amount_including_tax equals total_amount_excluding_tax + total_tax'
          : `Expected ${expected} from total_amount_excluding_tax + total_tax, got ${actual}`,
      },
    };
  }

  return {
    ...data,
    validation: {
      amount_check_passed: null,
      amount_check_message: 'Amount check skipped because one or more total fields are missing',
    },
  };
}

function applyInvoiceTotalAutofill(data: InvoiceResultData): InvoiceResultData {
  const totalExcludingTax = data.total_amount_excluding_tax;
  const totalTax = data.total_tax;
  const totalIncludingTax = data.total_amount_including_tax;

  if (
    typeof totalExcludingTax === 'number'
    && typeof totalTax === 'number'
    && totalIncludingTax === null
  ) {
    return {
      ...data,
      total_amount_excluding_tax: roundMoney(totalExcludingTax),
      total_tax: roundMoney(totalTax),
      total_amount_including_tax: roundMoney(totalExcludingTax + totalTax),
    };
  }

  return data;
}

function toNullableString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function toNullableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return roundMoney(value);
  }
  if (typeof value === 'string') {
    const normalized = value.replace(/[,%￥¥\s]/g, '').replace(/,/g, '');
    if (!normalized) return null;
    const parsed = Number(normalized);
    if (Number.isFinite(parsed)) {
      return roundMoney(parsed);
    }
  }
  return null;
}

function normalizeInvoiceItem(raw: any): InvoiceItem {
  return {
    name: toNullableString(raw?.name) ?? toNullableString(raw?.description),
    quantity: toNullableNumber(raw?.quantity),
    unit_price: toNullableNumber(raw?.unit_price) ?? toNullableNumber(raw?.unitPrice),
    amount: toNullableNumber(raw?.amount),
    tax_rate: toNullableNumber(raw?.tax_rate) ?? toNullableNumber(raw?.taxRate),
    tax_amount: toNullableNumber(raw?.tax_amount) ?? toNullableNumber(raw?.taxAmount),
  };
}

function normalizeInvoiceSchema(raw: any): InvoiceResultData {
  const sellerBlock = raw?.seller ?? {};
  const buyerBlock = raw?.buyer ?? {};
  const items = Array.isArray(raw?.items) ? raw.items.map((item: unknown) => normalizeInvoiceItem(item)) : [];

  const invoiceCode = toNullableString(raw?.invoice_code);
  const mergedInvoiceNumber = toNullableString(raw?.invoice_number);

  return {
    invoice_type: toNullableString(raw?.invoice_type),
    invoice_code: invoiceCode,
    invoice_number: mergedInvoiceNumber,
    invoice_date: toNullableString(raw?.invoice_date),
    validation: {
      amount_check_passed: null,
      amount_check_message: null,
    },
    seller: {
      name: toNullableString(sellerBlock?.name) ?? toNullableString(raw?.seller_name),
      tax_id: toNullableString(sellerBlock?.tax_id) ?? toNullableString(raw?.seller_tax_id),
    },
    buyer: {
      name: toNullableString(buyerBlock?.name) ?? toNullableString(raw?.buyer_name),
      tax_id: toNullableString(buyerBlock?.tax_id) ?? toNullableString(raw?.buyer_tax_id),
    },
    items,
    total_amount_excluding_tax: toNullableNumber(raw?.total_amount_excluding_tax) ?? toNullableNumber(raw?.subtotal),
    total_tax: toNullableNumber(raw?.total_tax),
    total_amount_including_tax: toNullableNumber(raw?.total_amount_including_tax) ?? toNullableNumber(raw?.total_amount),
  };
}

function ensurePdfjsPolyfills(): void {
  const globalAny = globalThis as any;

  if (typeof globalAny.DOMMatrix === 'undefined') {
    globalAny.DOMMatrix = class DOMMatrix {
      a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
      m11 = 1; m12 = 0; m13 = 0; m14 = 0;
      m21 = 0; m22 = 1; m23 = 0; m24 = 0;
      m31 = 0; m32 = 0; m33 = 1; m34 = 0;
      m41 = 0; m42 = 0; m43 = 0; m44 = 1;
      is2D = true;
      constructor(init?: any) {
        if (Array.isArray(init) && init.length >= 6) {
          this.a = init[0]; this.b = init[1]; this.c = init[2];
          this.d = init[3]; this.e = init[4]; this.f = init[5];
        }
      }
      multiply() { return new globalAny.DOMMatrix(); }
      preMultiplySelf() { return this; }
      invertSelf() { return this; }
      translate() { return new globalAny.DOMMatrix(); }
      scale() { return new globalAny.DOMMatrix(); }
      transformPoint(p: any) { return p || { x: 0, y: 0 }; }
      static fromMatrix() { return new globalAny.DOMMatrix(); }
    };
  }

  if (typeof globalAny.Path2D === 'undefined') {
    globalAny.Path2D = class Path2D {
      addPath() {}
    };
  }
}

async function extractPdfText(pdfPath: string): Promise<string> {
  ensurePdfjsPolyfills();
  const buffer = await readFile(pdfPath);
  const globalAny = globalThis as any;

  if (!globalAny.pdfjsWorker) {
    globalAny.pdfjsWorker = await import('pdfjs-dist/build/pdf.worker.mjs');
  }

  const pdfjs = await import('pdfjs-dist/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
  }).promise;

  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const pageText = content.items
      .filter((item: any) => 'str' in item)
      .map((item: any) => item.str)
      .join(' ')
      .trim();
    if (pageText) {
      pages.push(`--- Page ${i} ---\n${pageText}`);
    }
  }

  return pages.join('\n\n');
}

async function buildEmptyTextHint(pdfPath: string): Promise<string> {
  try {
    const fileStat = await stat(pdfPath);
    return ` PDF bytes: ${fileStat.size}.`;
  } catch {
    return '';
  }
}

async function extractInvoiceData(
  pdfPath: string,
  options: InvoiceToolOptions,
): Promise<InvoiceExtractionOutcome> {
  const absolutePdfPath = resolvePdfPath(pdfPath, options.sessionPath);
  const sourceFile = path.basename(absolutePdfPath);
  const queryFn = options.getQueryFn();

  if (!queryFn) {
    return { ok: false, error: 'No authenticated LLM connection is available for invoice extraction.', sourceFile };
  }

  if (!existsSync(absolutePdfPath)) {
    return { ok: false, error: `PDF file not found: ${absolutePdfPath}`, sourceFile };
  }

  const ext = path.extname(absolutePdfPath).toLowerCase();
  if (ext !== '.pdf') {
    return { ok: false, error: `Expected a PDF file, got: ${ext || '(no extension)'}`, sourceFile };
  }

  let convertedText: string;
  try {
    convertedText = await extractPdfText(absolutePdfPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `PDF text extraction failed: ${message}`, sourceFile };
  }

  if (!convertedText.trim()) {
    const hint = await buildEmptyTextHint(absolutePdfPath);
    return {
      ok: false,
      error: `PDF conversion produced no extractable text.${hint} This PDF is likely image-only or scanned. OCR is not allowed in this solution, so extraction stops here.`,
      sourceFile,
    };
  }

  const prompt = [
    'Extract structured invoice data from the converted PDF text below.',
    'Rules:',
    '- Do not use OCR and do not describe OCR attempts.',
    '- If the extracted text is insufficient, leave fields as null instead of guessing.',
    '- Never infer values from the file name, common invoice templates, or prior assumptions.',
    '- Return null for any scalar field you cannot determine reliably.',
    '- Return an empty array when no item rows can be determined reliably.',
    '- Preserve invoice identifiers exactly except trimming whitespace.',
    '- Normalize dates to YYYY-MM-DD when reliable.',
    '- Convert tax rates to decimal form, for example 13% -> 0.13.',
    '- Convert amounts to JSON numbers, not strings.',
    '- Do not invent missing values.',
    '',
    `<invoice_text path="${absolutePdfPath}">`,
    convertedText,
    '</invoice_text>',
  ].join('\n');

  let resultText: string;
  try {
    const result = await queryFn({
      prompt,
      systemPrompt: 'You extract invoice fields from machine-readable PDF text only. Do not use OCR. Do not guess from filenames or common formats. You must return valid JSON only.',
      temperature: 0,
      maxTokens: 3000,
      outputSchema: InvoiceOutputSchema as Record<string, unknown>,
    });
    resultText = result.text || '';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `invoice_extract failed: ${message}`, sourceFile };
  }

  if (!resultText.trim()) {
    return { ok: false, error: 'invoice_extract returned empty output.', sourceFile };
  }

  try {
    const parsed = JSON.parse(stripMarkdownFences(resultText)) as Record<string, unknown>;
    const normalized = normalizeInvoiceSchema(parsed);
    const withIdentifiers = normalizeInvoiceIdentifiers(normalized);
    const withType = inferInvoiceType(withIdentifiers, parsed);
    const withItems = applyItemInference(withType);
    const withTotals = applyInvoiceTotalAutofill(withItems);
    return { ok: true, data: applyValidation(withTotals), sourceFile };
  } catch {
    return { ok: false, error: `invoice_extract returned non-JSON output:\n${resultText}`, sourceFile };
  }
}

function formatBatchResult(result: InvoiceExtractionOutcome): BatchInvoiceResultData {
  if (result.ok) {
    return {
      source_file: result.sourceFile,
      extraction_error: null,
      ...result.data,
    };
  }

  return {
    source_file: result.sourceFile,
    extraction_error: result.error,
    ...buildEmptyInvoiceResult(),
  };
}

function toNormalizedExportInvoice(raw: unknown): NormalizedExportInvoice {
  const rawObject = raw && typeof raw === 'object' ? raw : {};
  const rawRecord = rawObject as Record<string, unknown>;
  const normalized = applyValidation(
    applyInvoiceTotalAutofill(
      applyItemInference(
        normalizeInvoiceIdentifiers(
          inferInvoiceType(normalizeInvoiceSchema(rawRecord), rawRecord),
        ),
      ),
    ),
  );

  return {
    ...normalized,
    source_file: toNullableString(rawRecord.source_file),
    extraction_error: toNullableString(rawRecord.extraction_error),
  };
}

function parseInvoiceExportPayload(resultsJson: string): InvoiceExportPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripMarkdownFences(resultsJson));
  } catch {
    throw new Error('resultsJson must be valid JSON.');
  }

  const invoices = (Array.isArray(parsed) ? parsed : [parsed]).map(toNormalizedExportInvoice);

  const invoiceRows = invoices.map((invoice) => ({
    source_file: invoice.source_file,
    extraction_error: invoice.extraction_error,
    invoice_type: invoice.invoice_type,
    invoice_code: invoice.invoice_code,
    invoice_number: invoice.invoice_number,
    invoice_date: invoice.invoice_date,
    seller_name: invoice.seller.name,
    seller_tax_id: invoice.seller.tax_id,
    buyer_name: invoice.buyer.name,
    buyer_tax_id: invoice.buyer.tax_id,
    total_amount_excluding_tax: invoice.total_amount_excluding_tax,
    total_tax: invoice.total_tax,
    total_amount_including_tax: invoice.total_amount_including_tax,
    validation_amount_check_passed: invoice.validation.amount_check_passed,
    validation_amount_check_message: invoice.validation.amount_check_message,
    item_count: invoice.items.length,
  }));

  const itemRows = invoices.flatMap((invoice) => invoice.items.map((item, index) => ({
    source_file: invoice.source_file,
    extraction_error: invoice.extraction_error,
    invoice_code: invoice.invoice_code,
    invoice_number: invoice.invoice_number,
    invoice_date: invoice.invoice_date,
    item_index: index + 1,
    name: item.name,
    quantity: item.quantity,
    unit_price: item.unit_price,
    amount: item.amount,
    tax_rate: item.tax_rate,
    tax_amount: item.tax_amount,
  })));

  return { invoices, invoiceRows, itemRows };
}

function toCellString(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  const cell = toCellString(value);
  if (/[",\n\r]/.test(cell)) {
    return `"${cell.replaceAll('"', '""')}"`;
  }
  return cell;
}

function toCsv(rows: Array<Record<string, string | number | boolean | null>>): string {
  if (rows.length === 0) {
    return '';
  }

  const headers = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => headers.map((header) => escapeCsvCell(row[header])).join(',')),
  ];
  return lines.join('\n') + '\n';
}

function buildTimestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function ensureExportDir(sessionPath: string): Promise<string> {
  const exportDir = path.join(sessionPath, 'exports');
  await mkdir(exportDir, { recursive: true });
  return exportDir;
}

async function resolveExportBasePath(sessionPath: string, outputPath: string | undefined, extension: string): Promise<string> {
  const exportDir = await ensureExportDir(sessionPath);

  if (!outputPath || !outputPath.trim()) {
    return path.join(exportDir, `invoice-export-${buildTimestamp()}${extension}`);
  }

  const expandedPath = outputPath.replaceAll('{{SESSION_PATH}}', sessionPath);
  const resolvedPath = path.isAbsolute(expandedPath)
    ? path.normalize(expandedPath)
    : path.resolve(sessionPath, expandedPath);

  await mkdir(path.dirname(resolvedPath), { recursive: true });
  return resolvedPath;
}

async function writeCsvExport(args: InvoiceExportArgs, sessionPath: string): Promise<ToolResult> {
  const payload = parseInvoiceExportPayload(args.resultsJson);
  const basePath = await resolveExportBasePath(sessionPath, args.outputPath, '.csv');
  const baseName = basePath.endsWith('.csv') ? basePath.slice(0, -4) : basePath;
  const invoicesCsvPath = `${baseName}-invoices.csv`;
  const itemsCsvPath = `${baseName}-items.csv`;

  await writeFile(invoicesCsvPath, `\uFEFF${toCsv(payload.invoiceRows)}`, 'utf-8');
  await writeFile(itemsCsvPath, `\uFEFF${toCsv(payload.itemRows)}`, 'utf-8');

  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        output_files: {
          invoices_csv: invoicesCsvPath,
          items_csv: itemsCsvPath,
        },
        invoice_rows: payload.invoiceRows.length,
        item_rows: payload.itemRows.length,
      }, null, 2),
    }],
  };
}

async function writeExcelExport(args: InvoiceExportArgs, sessionPath: string): Promise<ToolResult> {
  const payload = parseInvoiceExportPayload(args.resultsJson);
  const outputPath = await resolveExportBasePath(sessionPath, args.outputPath, '.xlsx');
  const finalOutputPath = outputPath.endsWith('.xlsx') ? outputPath : `${outputPath}.xlsx`;

  const xlsx = await import('xlsx');
  const workbook = xlsx.utils.book_new();
  const invoiceSheet = xlsx.utils.json_to_sheet(payload.invoiceRows);
  const itemSheet = xlsx.utils.json_to_sheet(payload.itemRows);

  xlsx.utils.book_append_sheet(workbook, invoiceSheet, 'invoices');
  xlsx.utils.book_append_sheet(workbook, itemSheet, 'items');
  xlsx.writeFile(workbook, finalOutputPath, { compression: true });

  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        output_file: finalOutputPath,
        invoice_rows: payload.invoiceRows.length,
        item_rows: payload.itemRows.length,
        sheets: ['invoices', 'items'],
      }, null, 2),
    }],
  };
}

export async function runInvoiceExtraction(
  args: InvoiceExtractArgs,
  options: InvoiceToolOptions,
): Promise<ToolResult> {
  const result = await extractInvoiceData(args.pdfPath, options);
  if (!result.ok) {
    return errorResponse(result.error);
  }

  return {
    content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
  };
}

export async function runInvoiceBatchExtraction(
  args: InvoiceBatchExtractArgs,
  options: InvoiceToolOptions,
): Promise<ToolResult> {
  if (args.pdfPaths.length === 0) {
    return errorResponse('At least one PDF path is required.');
  }

  const results = await Promise.all(args.pdfPaths.map((pdfPath) => extractInvoiceData(pdfPath, options)));
  const payload = results.map(formatBatchResult);

  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

export async function runInvoiceCsvExport(
  args: InvoiceExportArgs,
  options: InvoiceToolOptions,
): Promise<ToolResult> {
  try {
    return await writeCsvExport(args, options.sessionPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`invoice_export_csv failed: ${message}`);
  }
}

export async function runInvoiceExcelExport(
  args: InvoiceExportArgs,
  options: InvoiceToolOptions,
): Promise<ToolResult> {
  try {
    return await writeExcelExport(args, options.sessionPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`invoice_export_excel failed: ${message}`);
  }
}

export function createInvoiceTool(options: InvoiceToolOptions) {
  return tool(
    'invoice_extract',
    `Extract structured invoice fields from a single PDF attachment.

Use this when the user wants JSON output for one invoice PDF. The tool:
1. Extracts machine-readable PDF text with the bundled pdfjs parser
2. Runs structured LLM extraction with a fixed JSON schema
3. Returns only the normalized JSON object`,
    {
      pdfPath: z.string().min(1).describe('Absolute or session-relative path to the invoice PDF file'),
    },
    async (args) => runInvoiceExtraction(args, options),
    { annotations: { readOnlyHint: true } },
  );
}

export function createInvoiceBatchTool(options: InvoiceToolOptions) {
  return tool(
    'invoice_extract_batch',
    `Extract structured invoice fields from multiple PDF attachments in parallel.

Use this when the user uploads multiple invoice PDFs and wants a JSON array.
Each PDF is parsed independently through the same machine-readable text and
schema-constrained extraction pipeline as invoice_extract.`,
    {
      pdfPaths: z.array(z.string().min(1)).min(1).max(20)
        .describe('Absolute or session-relative paths to invoice PDF files'),
    },
    async (args) => runInvoiceBatchExtraction(args, options),
    { annotations: { readOnlyHint: true } },
  );
}

export function createInvoiceCsvExportTool(options: InvoiceToolOptions) {
  return tool(
    'invoice_export_csv',
    `Export one or more normalized invoice extraction results to CSV files.

Creates two UTF-8 CSV files:
1. An invoice-level table
2. An item-level table`,
    {
      resultsJson: z.string().min(1).describe('JSON string returned by invoice_extract or invoice_extract_batch'),
      outputPath: z.string().min(1).optional().describe('Optional absolute or session-relative output path prefix'),
    },
    async (args) => runInvoiceCsvExport(args, options),
  );
}

export function createInvoiceExcelExportTool(options: InvoiceToolOptions) {
  return tool(
    'invoice_export_excel',
    `Export one or more normalized invoice extraction results to a single Excel workbook.

Creates one .xlsx file with two sheets:
1. invoices
2. items`,
    {
      resultsJson: z.string().min(1).describe('JSON string returned by invoice_extract or invoice_extract_batch'),
      outputPath: z.string().min(1).optional().describe('Optional absolute or session-relative output path'),
    },
    async (args) => runInvoiceExcelExport(args, options),
  );
}
