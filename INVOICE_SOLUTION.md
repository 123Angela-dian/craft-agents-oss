# Invoice Recognition — 方案说明

## 方案思路

本方案在 Craft Agents 平台上实现了发票 PDF 的结构化识别与导出功能，核心流程分三步：

1. **PDF 文本提取**：使用 `pdfjs-dist` 库从 PDF 中提取机器可读文本，不依赖 OCR。
2. **LLM 结构化识别**：将提取的文本连同固定 JSON Schema 一起送入 LLM，通过约束输出格式获得标准化的发票 JSON。
3. **导出 CSV / Excel**：将识别结果导出为两张表——发票主表（invoice level）和明细表（item level）。

工具链：
- `invoice_extract` — 单张发票识别，返回 JSON
- `invoice_extract_batch` — 批量识别（最多 20 张），返回 JSON 数组
- `invoice_export_csv` — 导出两个 CSV 文件
- `invoice_export_excel` — 导出一个 Excel 工作簿（含两个 Sheet）

---

## Prompt 设计

### 系统提示（System Prompt）

```
You extract invoice fields from machine-readable PDF text only.
Do not use OCR. Do not guess from filenames or common formats.
You must return valid JSON only.
```

目的：严格约束 LLM 只从文本内容提取，不猜测，不编造。

### 用户 Prompt 核心规则

```
Extract structured invoice data from the converted PDF text below.
Rules:
- Do not use OCR and do not describe OCR attempts.
- If the extracted text is insufficient, leave fields as null instead of guessing.
- Never infer values from the file name, common invoice templates, or prior assumptions.
- Return null for any scalar field you cannot determine reliably.
- Return an empty array when no item rows can be determined reliably.
- Preserve invoice identifiers exactly except trimming whitespace.
- Normalize dates to YYYY-MM-DD when reliable.
- Convert tax rates to decimal form, for example 13% -> 0.13.
- Convert amounts to JSON numbers, not strings.
- Do not invent missing values.
```

### 输出 Schema（固定结构）

```json
{
  "invoice_type": "string | null",
  "invoice_code": "string | null",
  "invoice_number": "string | null",
  "invoice_date": "string | null",
  "validation": {
    "amount_check_passed": "boolean | null",
    "amount_check_message": "string | null"
  },
  "seller": { "name": "string | null", "tax_id": "string | null" },
  "buyer":  { "name": "string | null", "tax_id": "string | null" },
  "items": [
    {
      "name": "string | null",
      "quantity": "number | null",
      "unit_price": "number | null",
      "amount": "number | null",
      "tax_rate": "number | null",
      "tax_amount": "number | null"
    }
  ],
  "total_amount_excluding_tax": "number | null",
  "total_tax": "number | null",
  "total_amount_including_tax": "number | null"
}
```

通过 `outputSchema` 参数传入，强制 LLM 按 Schema 输出，减少格式错误。

---

## 运行方式

### 1. 启动服务

```bash
export PATH=/root/.local/bin:$PATH
export CRAFT_UV=/root/miniconda3/bin/uv
export CRAFT_SERVER_TOKEN=0123456789abcdef0123456789abcdef
export CRAFT_RPC_HOST=0.0.0.0
export CRAFT_WEBUI_DIR=apps/webui/dist
export CRAFT_BUNDLED_ASSETS_ROOT=$PWD/apps/electron
export DEEPSEEK_API_KEY=sk-你的真实密钥

cd /root/projects/angela-craft-agents-oss
bun run packages/server/src/index.ts --allow-insecure-bind
```

### 2. 网页端使用

登录后在对话框中：

**单张识别并导出 CSV：**
```
请使用 invoice-recognition skill 识别这张发票 PDF，先把完整 JSON 返回给我，然后再导出为 CSV
```

**只识别返回 JSON：**
```
请用 invoice_extract 工具识别这张发票 PDF，只返回 JSON 结果
```

**批量识别：**
```
请用 invoice_extract_batch 批量识别这几张发票 PDF，返回 JSON 数组
```

**导出 Excel：**
```
请用 invoice_export_excel 把刚才的 JSON 导出为 Excel
```

### 3. 导出文件位置

```
sessions/<session-id>/exports/
├── invoice-export-<timestamp>-invoices.csv   # 发票主表
└── invoice-export-<timestamp>-items.csv      # 明细表
```

---

## 遇到的难点

### 1. 图片型 PDF 无法提取文本

`pdfjs-dist` 只能提取机器可读文本，扫描件/图片型 PDF 提取结果为空。
**处理方式**：检测到空文本后直接报错提示用户，明确说明不支持 OCR，不猜测内容。

### 2. DeepSeek 不支持 `outputSchema` 强制输出

DeepSeek API 不支持 Anthropic SDK 的结构化输出参数，LLM 可能返回带 Markdown 代码块的 JSON。
**处理方式**：在解析前用 `stripMarkdownFences()` 清除 ` ```json ``` ` 包裹，再执行 `JSON.parse()`。

### 3. 发票号码格式问题

部分中国增值税发票将发票代码和发票号码合并为 20 位数字。
**处理方式**：`normalizeInvoiceIdentifiers()` 检测到 20 位纯数字时自动拆分：前 12 位为发票代码，后 8 位为发票号码。

### 4. 税率格式不统一

LLM 有时返回 `0.13`，有时返回 `13`（百分比形式）。
**处理方式**：Prompt 中明确要求税率转换为小数，同时在 `inferItemTaxRate()` 中通过 `tax_amount / amount` 反推税率兜底。

### 5. 环境变量 API Key 无法自动读取

原项目的环境变量凭证后端被禁用，每次启动都要手动在网页填写 API Key。
**处理方式**：恢复 `EnvironmentBackend`，支持从 `DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 环境变量自动读取对应连接的凭证。

---

## 核心文件

| 文件 | 说明 |
|------|------|
| `packages/shared/src/agent/invoice-tool.ts` | 发票工具全部实现 |
| `packages/shared/src/agent/session-scoped-tools.ts` | 工具注册入口 |
| `packages/session-tools-core/src/tool-defs.ts` | 工具定义声明 |
| `packages/shared/src/credentials/backends/env.ts` | 环境变量凭证后端 |
| `packages/shared/src/credentials/manager.ts` | 凭证管理器（注册环境变量后端）|
