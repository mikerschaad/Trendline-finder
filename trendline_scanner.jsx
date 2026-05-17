import { useState, useEffect, useCallback, useRef } from "react";

// ─── SYMBOLS TO SCAN ──────────────────────────────────────────────────────────
const SYMBOLS = [
  "BTCUSDT","ETHUSDT","BNBUSDT","SOLUSDT","XRPUSDT","ADAUSDT","AVAXUSDT",
  "DOGEUSDT","DOTUSDT","MATICUSDT","LINKUSDT","UNIUSDT","ATOMUSDT","LTCUSDT",
  "ETCUSDT","XLMUSDT","NEARUSDT","ALGOUSDT","FILUSDT","AAVEUSDT","SHIBUSDT",
  "TRXUSDT","ICPUSDT","APTUSDT","ARBUSDT","OPUSDT","INJUSDT","SUIUSDT",
  "TIAUSDT","WLDUSDT",
];

const TIMEFRAMES = [
  { id: "4h",  label: "4H",     interval: "4h",  limit: 300, minTouches: 4 },
  { id: "1d",  label: "Daily",  interval: "1d",  limit: 200, minTouches: 4 },
  { id: "1w",  label: "Weekly", interval: "1w",  limit: 100, minTouches: 4 },
];

const PIVOT_LOOKBACK   = 5;    // candles each side for pivot detection
const TOUCH_TOLERANCE  = 0.012; // 1.2% band around trendline counts as a touch
const ALERT_PROXIMITY  = 0.025; // within 2.5% = proximity alert
const BREAK_THRESHOLD  = 0.008; // 0.8% past line = confirmed break

// ─── BINANCE OHLCV ───────────────────────────────────────────────────────────
async function fetchOHLCV(symbol, interval, limit) {
  const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Binance ${res.status}`);
  const raw = await res.json();
  // [openTime, open, high, low, close, volume, ...]
  return raw.map((k) => ({
    t: k[0],
    o: parseFloat(k[1]),
    h: parseFloat(k[2]),
    l: parseFloat(k[3]),
    c: parseFloat(k[4]),
    v: parseFloat(k[5]),
  }));
}

// ─── PIVOT DETECTION ─────────────────────────────────────────────────────────
function findPivots(candles, lookback = PIVOT_LOOKBACK) {
  const highs = [], lows = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    const c = candles[i];
    let isHigh = true, isLow = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (candles[j].h >= c.h) isHigh = false;
      if (candles[j].l <= c.l) isLow  = false;
    }
    if (isHigh) highs.push({ i, price: c.h, t: c.t });
    if (isLow)  lows.push({  i, price: c.l, t: c.t });
  }
  return { highs, lows };
}

// ─── LINE VALUE AT INDEX ──────────────────────────────────────────────────────
function lineAt(p1, p2, idx) {
  if (p2.i === p1.i) return p1.price;
  return p1.price + ((p2.price - p1.price) / (p2.i - p1.i)) * (idx - p1.i);
}

// ─── TRENDLINE BUILDER ────────────────────────────────────────────────────────
// Returns all valid trendlines (≥ minTouches) from a set of pivots
function buildTrendlines(pivots, candles, type /* 'resistance'|'support' */, minTouches) {
  const lines = [];
  const n = pivots.length;

  for (let a = 0; a < n - 1; a++) {
    for (let b = a + 1; b < n; b++) {
      const p1 = pivots[a];
      const p2 = pivots[b];

      // Slope direction filter
      const slope = (p2.price - p1.price) / (p2.i - p1.i);

      // Count touches from p2 onward
      const touches = [p1, p2];
      for (let k = p2.i + 1; k < candles.length; k++) {
        const expected = lineAt(p1, p2, k);
        const hi = candles[k].h;
        const lo = candles[k].l;
        const ref = type === "resistance" ? hi : lo;
        const tol = expected * TOUCH_TOLERANCE;
        if (Math.abs(ref - expected) <= tol) {
          touches.push({ i: k, price: ref, t: candles[k].t });
        }
      }

      if (touches.length < minTouches) continue;

      // Current price vs line
      const lastIdx   = candles.length - 1;
      const lastClose = candles[lastIdx].c;
      const lineNow   = lineAt(p1, p2, lastIdx);
      const diff      = (lastClose - lineNow) / lineNow;

      let status = "watching";
      if (type === "resistance") {
        if (diff >  BREAK_THRESHOLD)  status = "breakout";
        else if (diff > -ALERT_PROXIMITY) status = "touching";
      } else {
        if (diff < -BREAK_THRESHOLD)  status = "breakdown";
        else if (diff <  ALERT_PROXIMITY) status = "touching";
      }

      // Determine if diagonal or horizontal
      const totalMove = Math.abs(p2.price - p1.price) / p1.price;
      const kind = totalMove < 0.005 ? "horizontal" : "diagonal";

      lines.push({
        type,
        kind,
        touches: touches.length,
        slope,
        p1, p2,
        lineNow,
        lastClose,
        diff,
        status,
        firstTouch: touches[0].t,
        lastTouch:  touches[touches.length - 1].t,
      });
    }
  }

  // De-duplicate: keep only the strongest line per "zone"
  lines.sort((a, b) => b.touches - a.touches);
  const kept = [];
  for (const line of lines) {
    const zone = line.lineNow;
    const dupe = kept.find((k) => Math.abs(k.lineNow - zone) / zone < 0.015 && k.type === line.type);
    if (!dupe) kept.push(line);
    if (kept.length >= 8) break; // max 8 lines per direction per symbol/tf
  }
  return kept;
}

// ─── MAIN ANALYSIS ENGINE ─────────────────────────────────────────────────────
async function analyzeSymbol(symbol, tf) {
  const candles = await fetchOHLCV(symbol, tf.interval, tf.limit);
  if (candles.length < 30) return [];

  const { highs, lows } = findPivots(candles);
  const resistances = buildTrendlines(highs, candles, "resistance", tf.minTouches);
  const supports    = buildTrendlines(lows,  candles, "support",    tf.minTouches);

  const all = [...resistances, ...supports];
  // Only return lines that are actionable
  return all
    .filter((l) => l.status !== "watching")
    .map((l) => ({
      symbol,
      tf: tf.id,
      tfLabel: tf.label,
      ...l,
    }));
}

// ─── FORMAT HELPERS ───────────────────────────────────────────────────────────
const fmtP = (n) => {
  if (n >= 1000) return `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (n >= 1)    return `$${n.toFixed(3)}`;
  return `$${n.toFixed(6)}`;
};
const fmtPct = (n) => `${n >= 0 ? "+" : ""}${(n * 100).toFixed(2)}%`;
const fmtDate = (ts) => new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const ticker = (s) => s.replace("USDT", "");

// ─── STATUS CONFIG ────────────────────────────────────────────────────────────
const STATUS = {
  breakout:  { label: "BREAKOUT ↑",  color: "#00f5a0", bg: "rgba(0,245,160,0.10)", border: "rgba(0,245,160,0.25)", glow: "#00f5a0" },
  breakdown: { label: "BREAKDOWN ↓", color: "#ff3d71", bg: "rgba(255,61,113,0.10)", border: "rgba(255,61,113,0.25)", glow: "#ff3d71" },
  touching:  { label: "TOUCHING ◈",  color: "#f5c518", bg: "rgba(245,197,24,0.08)", border: "rgba(245,197,24,0.22)", glow: "#f5c518" },
};

const TF_COLOR = { "4h": "#4fc3f7", "1d": "#a78bfa", "1w": "#fb923c" };

// ─── SIGNAL CARD ──────────────────────────────────────────────────────────────
function SignalCard({ sig }) {
  const st = STATUS[sig.status];
  const isBreak = sig.status === "breakout" || sig.status === "breakdown";

  return (
    <div style={{
      background: st.bg,
      border: `1px solid ${st.border}`,
      borderRadius: 12,
      padding: "14px 16px",
      position: "relative",
      overflow: "hidden",
      animation: isBreak ? "cardPulse 2s ease-in-out infinite" : undefined,
    }}>
      {/* Glow strip */}
      <div style={{
        position: "absolute", left: 0, top: 0, bottom: 0, width: 3,
        background: st.color, borderRadius: "12px 0 0 12px",
        boxShadow: `0 0 12px ${st.glow}`,
      }} />

      {/* Header */}
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{
            fontSize: 18, fontWeight: 900, color: "#eef2f7",
            fontFamily: "monospace", letterSpacing: -0.5,
          }}>{ticker(sig.symbol)}</span>
          <span style={{
            fontSize: 9, fontWeight: 700, letterSpacing: 1.2,
            color: TF_COLOR[sig.tf],
            background: `${TF_COLOR[sig.tf]}18`,
            border: `1px solid ${TF_COLOR[sig.tf]}33`,
            padding: "2px 7px", borderRadius: 4,
          }}>{sig.tfLabel}</span>
          <span style={{
            fontSize: 8, letterSpacing: 0.8, color: "#4a6070",
            background: "rgba(255,255,255,0.04)",
            border: "1px solid rgba(255,255,255,0.07)",
            padding: "2px 6px", borderRadius: 4,
          }}>{sig.kind.toUpperCase()}</span>
        </div>
        <span style={{
          fontSize: 10, fontWeight: 800, letterSpacing: 1,
          color: st.color, animation: isBreak ? "blink 1s infinite" : undefined,
        }}>{st.label}</span>
      </div>

      {/* Price row */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginBottom: 10 }}>
        {[
          ["PRICE", fmtP(sig.lastClose), "#c8d6e5"],
          ["TRENDLINE", fmtP(sig.lineNow), st.color],
          ["DISTANCE", fmtPct(sig.diff), sig.diff >= 0 ? "#00f5a0" : "#ff6b7a"],
        ].map(([label, val, color]) => (
          <div key={label} style={{ background: "rgba(0,0,0,0.2)", borderRadius: 7, padding: "7px 10px" }}>
            <div style={{ fontSize: 7, color: "#2a3a4a", letterSpacing: 1, marginBottom: 3 }}>{label}</div>
            <div style={{ fontSize: 12, fontWeight: 700, color, fontFamily: "monospace" }}>{val}</div>
          </div>
        ))}
      </div>

      {/* Touches + dates */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {/* Touch dots */}
          <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
            {Array.from({ length: Math.min(sig.touches, 10) }).map((_, i) => (
              <div key={i} style={{
                width: i < 4 ? 7 : 5,
                height: i < 4 ? 7 : 5,
                borderRadius: "50%",
                background: i < 4 ? st.color : `${st.color}55`,
                boxShadow: i < 4 ? `0 0 4px ${st.glow}` : undefined,
              }} />
            ))}
            <span style={{ fontSize: 9, color: st.color, marginLeft: 4, fontWeight: 700 }}>
              {sig.touches} touches
            </span>
          </div>
          <div style={{ fontSize: 8, color: "#253040" }}>
            {sig.type === "resistance" ? "▲ RESISTANCE" : "▼ SUPPORT"}
          </div>
        </div>
        <div style={{ fontSize: 8, color: "#253040", textAlign: "right", lineHeight: 1.6 }}>
          <div>First: {fmtDate(sig.firstTouch)}</div>
          <div>Last: {fmtDate(sig.lastTouch)}</div>
        </div>
      </div>
    </div>
  );
}

// ─── STAT PILL ────────────────────────────────────────────────────────────────
function StatPill({ label, value, color }) {
  return (
    <div style={{
      background: "rgba(255,255,255,0.03)",
      border: "1px solid rgba(255,255,255,0.07)",
      borderRadius: 10, padding: "12px 18px", flex: 1, minWidth: 120,
    }}>
      <div style={{ fontSize: 8, color: "#253040", letterSpacing: 1.5, textTransform: "uppercase", marginBottom: 5 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 800, color: color || "#e8ecf0", fontFamily: "monospace" }}>{value}</div>
    </div>
  );
}

// ─── SCAN PROGRESS ────────────────────────────────────────────────────────────
function ScanProgress({ current, total, symbol }) {
  const pct = total > 0 ? (current / total) * 100 : 0;
  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8, fontSize: 10, color: "#2a4050" }}>
        <span style={{ letterSpacing: 1 }}>SCANNING {symbol || "…"}</span>
        <span style={{ color: "#4fc3f7" }}>{current}/{total} symbols</span>
      </div>
      <div style={{ height: 3, background: "rgba(255,255,255,0.05)", borderRadius: 2, overflow: "hidden" }}>
        <div style={{
          width: `${pct}%`, height: "100%", borderRadius: 2,
          background: "linear-gradient(90deg,#0070f3,#00f5a0)",
          transition: "width 0.4s ease",
          boxShadow: "0 0 10px #00f5a088",
        }} />
      </div>
    </div>
  );
}

// ─── EMPTY STATE ──────────────────────────────────────────────────────────────
function EmptyState({ filter }) {
  return (
    <div style={{
      textAlign: "center", padding: "60px 20px",
      color: "#1e2a35", fontSize: 11, letterSpacing: 1.5,
    }}>
      <div style={{ fontSize: 32, marginBottom: 16, opacity: 0.3 }}>◈</div>
      <div>NO {filter.toUpperCase()} SIGNALS DETECTED</div>
      <div style={{ fontSize: 9, marginTop: 8, color: "#152030" }}>
        All scanned assets are holding within trendline bands
      </div>
    </div>
  );
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
export default function TrendlineScanner() {
  const [signals, setSignals]         = useState([]);
  const [scanning, setScanning]       = useState(false);
  const [scanProgress, setScanProgress] = useState({ current: 0, total: 0, symbol: "" });
  const [lastScan, setLastScan]       = useState(null);
  const [error, setError]             = useState(null);
  const [tfFilter, setTfFilter]       = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [typeFilter, setTypeFilter]   = useState("all");
  const [sortBy, setSortBy]           = useState("status");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const timerRef = useRef();
  const abortRef = useRef(false);

  const runScan = useCallback(async () => {
    if (scanning) return;
    setScanning(true);
    setError(null);
    abortRef.current = false;

    const total = SYMBOLS.length * TIMEFRAMES.length;
    setScanProgress({ current: 0, total, symbol: "" });

    const found = [];
    let done = 0;

    for (const symbol of SYMBOLS) {
      if (abortRef.current) break;
      for (const tf of TIMEFRAMES) {
        if (abortRef.current) break;
        setScanProgress({ current: done, total, symbol: `${ticker(symbol)} ${tf.label}` });
        try {
          const sigs = await analyzeSymbol(symbol, tf);
          found.push(...sigs);
        } catch (e) {
          // Skip failed symbols silently
        }
        done++;
        // Small delay to avoid rate limiting
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    if (!abortRef.current) {
      setSignals(found);
      setLastScan(new Date());
      setScanProgress({ current: total, total, symbol: "" });
    }
    setScanning(false);
  }, [scanning]);

  // Initial scan + auto-refresh every 15 min
  useEffect(() => {
    runScan();
    if (autoRefresh) {
      timerRef.current = setInterval(runScan, 15 * 60 * 1000);
    }
    return () => {
      clearInterval(timerRef.current);
      abortRef.current = true;
    };
  }, [autoRefresh]);

  // Filtered + sorted signals
  const displayed = signals
    .filter((s) => tfFilter === "all"     || s.tf === tfFilter)
    .filter((s) => statusFilter === "all" || s.status === statusFilter)
    .filter((s) => typeFilter === "all"   || s.type === typeFilter)
    .sort((a, b) => {
      if (sortBy === "status") {
        const order = { breakout: 0, breakdown: 1, touching: 2 };
        return (order[a.status] ?? 3) - (order[b.status] ?? 3);
      }
      if (sortBy === "touches") return b.touches - a.touches;
      if (sortBy === "proximity") return Math.abs(a.diff) - Math.abs(b.diff);
      return 0;
    });

  const breakouts   = signals.filter((s) => s.status === "breakout").length;
  const breakdowns  = signals.filter((s) => s.status === "breakdown").length;
  const touchings   = signals.filter((s) => s.status === "touching").length;
  const totalScanned = SYMBOLS.length;

  return (
    <div style={{
      minHeight: "100vh",
      background: "#030609",
      color: "#dde6f0",
      fontFamily: "'IBM Plex Mono', monospace",
      paddingBottom: 80,
    }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;700&family=Bebas+Neue&display=swap');
        @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.55} }
        @keyframes blink { 0%,100%{opacity:1} 40%{opacity:0.15} }
        @keyframes spin { to{transform:rotate(360deg)} }
        @keyframes cardPulse { 0%,100%{box-shadow:none} 50%{box-shadow:0 0 20px rgba(255,255,255,0.06)} }
        @keyframes scanLine { 0%{transform:translateX(-100%)} 100%{transform:translateX(400%)} }
        ::-webkit-scrollbar { width:5px; }
        ::-webkit-scrollbar-track { background:#060a0f; }
        ::-webkit-scrollbar-thumb { background:#1a2535; border-radius:3px; }
        .pill { cursor:pointer; border:none; font-family:inherit; font-size:10px; letter-spacing:1px; text-transform:uppercase; padding:6px 13px; border-radius:6px; transition:all 0.2s; }
        .pill-tf  { background:rgba(79,195,247,0.06); color:#2a4a5a; border:1px solid rgba(79,195,247,0.1); }
        .pill-tf.on  { background:rgba(79,195,247,0.15); color:#4fc3f7; border-color:rgba(79,195,247,0.35); }
        .pill-st  { background:rgba(255,255,255,0.03); color:#2a4050; border:1px solid rgba(255,255,255,0.07); }
        .pill-st.on  { background:rgba(245,197,24,0.1); color:#f5c518; border-color:rgba(245,197,24,0.3); }
        .sort-btn { cursor:pointer; border:1px solid rgba(255,255,255,0.07); background:rgba(255,255,255,0.02); font-family:inherit; font-size:9px; letter-spacing:0.8px; text-transform:uppercase; padding:5px 10px; border-radius:5px; transition:all 0.2s; color:#2a4050; }
        .sort-btn.on { color:#a78bfa; border-color:rgba(167,139,250,0.35); background:rgba(167,139,250,0.08); }
        .scan-btn { cursor:pointer; border:none; font-family:inherit; font-size:10px; letter-spacing:1.5px; text-transform:uppercase; padding:8px 20px; border-radius:7px; transition:all 0.25s; font-weight:700; }
      `}</style>

      {/* ── HEADER ── */}
      <div style={{
        position: "sticky", top: 0, zIndex: 200,
        background: "rgba(3,6,9,0.94)", backdropFilter: "blur(16px)",
        borderBottom: "1px solid rgba(255,255,255,0.05)",
      }}>
        {/* Scan progress bar */}
        {scanning && (
          <div style={{ height: 2, background: "rgba(255,255,255,0.04)", overflow: "hidden", position: "relative" }}>
            <div style={{
              position: "absolute", inset: 0,
              background: "linear-gradient(90deg,transparent,#00f5a0,transparent)",
              animation: "scanLine 1.8s ease-in-out infinite",
              width: "30%",
            }} />
          </div>
        )}
        <div style={{ maxWidth: 1400, margin: "0 auto", padding: "0 28px", display: "flex", alignItems: "center", justifyContent: "space-between", height: 62 }}>
          {/* Logo */}
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <div style={{ position: "relative" }}>
              <div style={{
                fontSize: 26, fontFamily: "Bebas Neue, sans-serif",
                letterSpacing: 2, lineHeight: 1,
                background: "linear-gradient(135deg,#e8f0fe,#4fc3f7)",
                WebkitBackgroundClip: "text", WebkitTextFillColor: "transparent",
              }}>TRENDLINE</div>
              <div style={{
                fontSize: 26, fontFamily: "Bebas Neue, sans-serif",
                letterSpacing: 2, lineHeight: 1,
                background: "linear-gradient(135deg,#00f5a0,#0070f3)",
                WebkitBackgroundClip: "text", WebkitTextFillColor: "transparent",
                marginTop: -4,
              }}>SCANNER</div>
            </div>
            <div style={{ borderLeft: "1px solid rgba(255,255,255,0.08)", paddingLeft: 14 }}>
              <div style={{ fontSize: 8, color: "#1e2e3a", letterSpacing: 1.2, lineHeight: 2 }}>4H · DAILY · WEEKLY</div>
              <div style={{ fontSize: 8, color: "#1e2e3a", letterSpacing: 1.2 }}>4+ TOUCH TRENDLINES</div>
            </div>
          </div>

          {/* Status */}
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            {breakouts > 0 && (
              <div style={{ fontSize: 10, color: "#00f5a0", animation: "blink 1.2s infinite", letterSpacing: 1 }}>
                ● {breakouts} BREAKOUT{breakouts > 1 ? "S" : ""}
              </div>
            )}
            {breakdowns > 0 && (
              <div style={{ fontSize: 10, color: "#ff3d71", animation: "blink 1.4s infinite", letterSpacing: 1 }}>
                ● {breakdowns} BREAKDOWN{breakdowns > 1 ? "S" : ""}
              </div>
            )}
            {touchings > 0 && (
              <div style={{ fontSize: 10, color: "#f5c518", letterSpacing: 1 }}>
                ◈ {touchings} TOUCHING
              </div>
            )}
            <div style={{ fontSize: 9, color: "#152028", textAlign: "right", lineHeight: 1.8 }}>
              {scanning
                ? <span style={{ color: "#4fc3f7", animation: "pulse 1s infinite" }}>SCANNING {scanProgress.symbol}…</span>
                : lastScan && <span>Last scan {lastScan.toLocaleTimeString()}</span>
              }
            </div>
            <button
              className="scan-btn"
              disabled={scanning}
              onClick={runScan}
              style={{
                background: scanning
                  ? "rgba(255,255,255,0.04)"
                  : "linear-gradient(135deg,#0070f3,#00f5a0)",
                color: scanning ? "#2a4050" : "#fff",
                boxShadow: scanning ? "none" : "0 0 20px rgba(0,112,243,0.35)",
              }}
            >
              {scanning ? "SCANNING…" : "↺ RESCAN"}
            </button>
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 1400, margin: "0 auto", padding: "24px 28px" }}>

        {/* ── STAT PILLS ── */}
        <div style={{ display: "flex", gap: 10, marginBottom: 24, flexWrap: "wrap" }}>
          <StatPill label="Symbols Scanned" value={totalScanned} />
          <StatPill label="Timeframes" value="4H · 1D · 1W" color="#4fc3f7" />
          <StatPill label="Min Touches" value="4+" color="#a78bfa" />
          <StatPill label="Breakouts" value={breakouts} color="#00f5a0" />
          <StatPill label="Breakdowns" value={breakdowns} color="#ff3d71" />
          <StatPill label="Touching" value={touchings} color="#f5c518" />
          <StatPill label="Total Signals" value={signals.length} color="#4fc3f7" />
        </div>

        {/* ── SCAN PROGRESS (only while scanning) ── */}
        {scanning && (
          <ScanProgress
            current={scanProgress.current}
            total={scanProgress.total}
            symbol={scanProgress.symbol}
          />
        )}

        {/* ── FILTERS ── */}
        <div style={{
          display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
          padding: "12px 16px", marginBottom: 16,
          background: "rgba(255,255,255,0.02)", borderRadius: 10,
          border: "1px solid rgba(255,255,255,0.05)",
        }}>
          {/* Timeframe */}
          <span style={{ fontSize: 8, color: "#1e2a35", letterSpacing: 1, marginRight: 4 }}>TF</span>
          {[["all","All TF"],["4h","4H"],["1d","Daily"],["1w","Weekly"]].map(([id,label]) => (
            <button key={id} className={`pill pill-tf ${tfFilter===id?"on":""}`} onClick={() => setTfFilter(id)}>{label}</button>
          ))}

          <div style={{ width: 1, height: 20, background: "rgba(255,255,255,0.07)", margin: "0 8px" }} />

          {/* Status */}
          <span style={{ fontSize: 8, color: "#1e2a35", letterSpacing: 1, marginRight: 4 }}>STATUS</span>
          {[["all","All"],["breakout","Breakouts"],["breakdown","Breakdowns"],["touching","Touching"]].map(([id,label]) => (
            <button key={id} className={`pill pill-st ${statusFilter===id?"on":""}`} onClick={() => setStatusFilter(id)}>{label}</button>
          ))}

          <div style={{ width: 1, height: 20, background: "rgba(255,255,255,0.07)", margin: "0 8px" }} />

          {/* Type */}
          <span style={{ fontSize: 8, color: "#1e2a35", letterSpacing: 1, marginRight: 4 }}>TYPE</span>
          {[["all","All"],["resistance","Resistance"],["support","Support"]].map(([id,label]) => (
            <button key={id} className={`pill pill-st ${typeFilter===id?"on":""}`} onClick={() => setTypeFilter(id)}>{label}</button>
          ))}

          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 7 }}>
            <span style={{ fontSize: 8, color: "#1e2a35", letterSpacing: 1 }}>SORT</span>
            {[["status","Priority"],["touches","Touches"],["proximity","Proximity"]].map(([id,label]) => (
              <button key={id} className={`sort-btn ${sortBy===id?"on":""}`} onClick={() => setSortBy(id)}>{label}</button>
            ))}
          </div>
        </div>

        {/* ── LEGEND ── */}
        <div style={{
          display: "flex", gap: 20, alignItems: "center", flexWrap: "wrap",
          padding: "8px 16px", marginBottom: 20,
          fontSize: 8, color: "#1e2a35", letterSpacing: 0.8,
          borderBottom: "1px solid rgba(255,255,255,0.04)",
        }}>
          <span style={{ color: "#00f5a0" }}>■ BREAKOUT</span> = closed {(BREAK_THRESHOLD*100).toFixed(1)}%+ above resistance
          <span style={{ color: "#ff3d71" }}>■ BREAKDOWN</span> = closed {(BREAK_THRESHOLD*100).toFixed(1)}%+ below support
          <span style={{ color: "#f5c518" }}>■ TOUCHING</span> = price within {(ALERT_PROXIMITY*100).toFixed(1)}% of trendline
          <span style={{ color: "#253040" }}>● filled dots</span> = confirmed touches · <span style={{ color: "#253040" }}>○ faded</span> = extra touches
          <span style={{ color: "#4fc3f7", marginLeft: "auto" }}>4H</span>
          <span style={{ color: "#a78bfa" }}>DAILY</span>
          <span style={{ color: "#fb923c" }}>WEEKLY</span>
        </div>

        {/* ── SIGNAL GRID ── */}
        {!scanning && signals.length === 0 ? (
          <div style={{ textAlign: "center", padding: "80px 0", color: "#1e2a35" }}>
            <div style={{ fontSize: 36, animation: "spin 2s linear infinite", display: "inline-block", marginBottom: 16 }}>◈</div>
            <div style={{ fontSize: 11, letterSpacing: 2 }}>INITIALIZING SCAN ENGINE…</div>
          </div>
        ) : displayed.length === 0 ? (
          <EmptyState filter={statusFilter === "all" ? "matching" : statusFilter} />
        ) : (
          <div style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
            gap: 12,
          }}>
            {displayed.map((sig, i) => (
              <SignalCard key={`${sig.symbol}-${sig.tf}-${sig.type}-${i}`} sig={sig} />
            ))}
          </div>
        )}

        {/* ── AUTO REFRESH TOGGLE ── */}
        <div style={{ marginTop: 40, display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 9, color: "#1a2530" }}>
          <div style={{ letterSpacing: 1 }}>
            PIVOT LOOKBACK: {PIVOT_LOOKBACK} CANDLES · TOUCH TOLERANCE: {(TOUCH_TOLERANCE*100).toFixed(1)}% · ALERT ZONE: {(ALERT_PROXIMITY*100).toFixed(1)}% · NOT FINANCIAL ADVICE
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span>AUTO REFRESH (15 MIN)</span>
            <div
              onClick={() => setAutoRefresh((v) => !v)}
              style={{
                width: 34, height: 18, borderRadius: 9, cursor: "pointer",
                background: autoRefresh ? "#0070f3" : "rgba(255,255,255,0.08)",
                position: "relative", transition: "background 0.3s",
                border: "1px solid rgba(255,255,255,0.1)",
              }}
            >
              <div style={{
                position: "absolute", top: 2,
                left: autoRefresh ? 16 : 2,
                width: 12, height: 12, borderRadius: "50%",
                background: "#fff", transition: "left 0.3s",
                boxShadow: "0 1px 3px rgba(0,0,0,0.4)",
              }} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
