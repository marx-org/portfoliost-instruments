// Raw fixture HTTP edge on the approved cachest destination inside test Compose.
// Not a production provider, cache implementation or data seed.
import { createServer } from "node:http"
import { readFileSync } from "node:fs"

const fixture = JSON.parse(readFileSync("test/fixtures/dividend-research/dataset-inputs.json", "utf8"))
let fundamentals = 0, dividends = 0
createServer((req, res) => {
  const url = new URL(req.url, "http://cachest:8080")
  res.setHeader("content-type", "application/json")
  if (url.pathname === "/health") return res.end('{"status":"ok"}')
  if (url.pathname === "/stats") return res.end(JSON.stringify({ fundamentals, dividends }))
  if (url.pathname === `/fundamentals/${fixture.symbol}` && url.searchParams.get("period") === "annual") {
    const body = fixture.statements[url.searchParams.get("statement")]
    if (body) { fundamentals++; return res.end(JSON.stringify(body)) }
  }
  if (url.pathname === `/dividends/${fixture.symbol}`) { dividends++; return res.end(JSON.stringify(fixture.dividends)) }
  res.statusCode = 404; res.end('{"error":"NotFound"}')
}).listen(8080, "0.0.0.0")
