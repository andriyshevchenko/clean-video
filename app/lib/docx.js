'use strict';
// Найпростіший Word-файл з Markdown (заголовки, абзаци, **жирне**, списки, цитати). Саме .docx, бо конектор Google Drive
// у Claude читає Google Docs, PDF і Word, а .md у списку підтримуваних немає.
const { zip } = require('./zip');

const esc = (s) => String(s).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const runs = (s) => s.split(/(\*\*[^*\n]+\*\*)/).filter(Boolean).map((p) => {
  const b = /^\*\*(.+)\*\*$/.exec(p);
  return `<w:r>${b ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(b ? b[1] : p)}</w:t></w:r>`;
}).join('');
const para = (style, s) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${runs(s)}</w:p>`;
function body(md) {
  const out = [];
  for (const l of String(md).split(/\r?\n/)) {
    if (!l.trim()) continue;
    const h = /^(#{1,3}) (.+)$/.exec(l), q = /^> ?(.*)$/.exec(l), li = /^[-*] (.+)$/.exec(l);
    out.push(h ? para('Heading' + h[1].length, h[2]) : q ? para('Quote', q[1]) : li ? para('ListItem', '• ' + li[1]) : para('', l));
  }
  return out.join('');
}
const style = (id, name, ppr, rpr, extra = '') => `<w:style w:type="paragraph" w:styleId="${id}"${extra}><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:pPr>${ppr}</w:pPr><w:rPr>${rpr}</w:rPr></w:style>`;
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const STYLES = `${X}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>`
  + style('Heading1', 'heading 1', '<w:keepNext/><w:spacing w:before="0" w:after="160"/><w:outlineLvl w:val="0"/>', '<w:b/><w:sz w:val="36"/>')
  + style('Heading2', 'heading 2', '<w:keepNext/><w:spacing w:before="280" w:after="100"/><w:outlineLvl w:val="1"/>', '<w:b/><w:sz w:val="27"/>')
  + style('Heading3', 'heading 3', '<w:keepNext/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="2"/>', '<w:b/><w:sz w:val="23"/>')
  + style('Quote', 'Quote', '<w:ind w:left="360"/>', '<w:i/>') + style('ListItem', 'List Item', '<w:spacing w:after="60"/><w:ind w:left="360" w:hanging="200"/>', '') + '</w:styles>';
// md -> Buffer
function docx(md) {
  return zip([
    { name: '[Content_Types].xml', data: `${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/_rels/document.xml.rels', data: `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'word/styles.xml', data: STYLES },
    { name: 'word/document.xml', data: `${X}<w:document ${W}><w:body>${body(md)}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  ], new Date(2026, 0, 1));   // сталий час усередині: однаковий вміст - однаковий файл, диск не синхронізує дарма
}
module.exports = { docx };
