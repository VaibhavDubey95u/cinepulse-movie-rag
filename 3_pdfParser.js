import * as fs from "fs";
import pdf from "pdf-parse/lib/pdf-parse.js";

/**
 * Reads a PDF file from disk and returns its raw text content.
 * @param {string} pdfPath - Absolute or relative path to the PDF file.
 * @returns {Promise<string>} The extracted plain text.
 */
async function parsePDF(pdfPath) {
  console.log(`📄 Reading PDF: ${pdfPath}`);
  const buffer = fs.readFileSync(pdfPath);
  const data = await pdf(buffer);
  console.log(`✅ PDF parsed: ${data.numpages} pages, ${data.text.length} characters`);
  return data.text;
}

export { parsePDF };
