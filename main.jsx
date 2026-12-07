
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

const emojis = ["⚡","💙","🔥","😍","👍","❤️","😂","🎉","😮","🙏","🥰","💯"];
const MAX_EMOJIS = 4;
const stripVS = s => s.replace(/️/g, "");
const EMOJI_MAP = new Map(emojis.map(e => [stripVS(e), e]));
const graphemes = typeof Intl !== "undefined" && Intl.Segmenter
  ? new Intl.Segmenter("id", { granularity: "grapheme" })
  : null;

// "⚡,💙" / "⚡, 💙" / "⚡💙" -> ["⚡","💙"]
function parseEmojis(text) {
  const result = [];
  const invalid = [];
  for (const part of String(text || "").split(/[,，、\s]+/)) {
    if (!part) continue;
    const pieces = graphemes ? [...graphemes.segment(part)].map(s => s.segment) : Array.from(part);
    for (const piece of pieces) {
      const key = stripVS(piece.trim());
      if (!key) continue;
      const canon = EMOJI_MAP.get(key);
      if (!canon) { invalid.push(piece); continue; }
      if (!result.includes(canon)) result.push(canon);
    }
  }
  return { emojis: result, invalid };
}

// Browser hanya memanggil endpoint panel sendiri (/api/...).
// Endpoint & API key asli hanya ada di server.
const REACTION_TIMEOUT_MS = 240000; // 4 menit, lebih lama dari timeout server (min 2 menit)

async function api(path, options = {}, token) {
  const { timeoutMs = 30000, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(path, {
      ...rest,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(rest.headers || {})
      }
    });
  } catch (err) {
    if (err.name === "AbortError") throw new Error("Request terlalu lama, coba lagi.");
    throw new Error("Tidak bisa terhubung ke server panel.");
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Terjadi kesalahan.");
  return data;
}

function App() {
  const [token,setToken] = useState(localStorage.getItem("raf_token") || "");
  const [user,setUser] = useState(null);
  const [authMode,setAuthMode] = useState("login");
  const [email,setEmail] = useState("");
  const [password,setPassword] = useState("");
  const [channelUrl,setChannelUrl] = useState("");
  const [selectedEmojis,setSelectedEmojis] = useState(["⚡"]);
  const [emojiText,setEmojiText] = useState("⚡");
  const [emojiError,setEmojiError] = useState("");
  const [used,setUsed] = useState(0);
  const [reactionCount,setReactionCount] = useState(0);
  const [progressDraft,setProgressDraft] = useState("0");
  const [history,setHistory] = useState([]);
  const [users,setUsers] = useState([]);
  const [quota,setQuota] = useState({});
  const [orders,setOrders] = useState([]);
  const [userOrders,setUserOrders] = useState([]);
  const [packageLimit,setPackageLimit] = useState(20);
  const [paymentNote,setPaymentNote] = useState("");
  const [tab,setTab] = useState("reaction");
  const [busy,setBusy] = useState(false);
  const [elapsed,setElapsed] = useState(0);
  useEffect(()=>{
    if(!busy){ setElapsed(0); return; }
    const t0 = Date.now();
    const id = setInterval(()=>setElapsed(Math.floor((Date.now()-t0)/1000)),1000);
    return ()=>clearInterval(id);
  },[busy]);
  const [notice,setNotice] = useState(null);
  const [showPass,setShowPass] = useState(false);

  const reactionProgress = Math.min(100, (reactionCount / 2000) * 100);

  const saveReactionCount = async () => {
    const count = Number(progressDraft);
    if (!Number.isInteger(count) || count < 0 || count > 2000) {
      flash("error", "Jumlah harus 0 sampai 2000.");
      setProgressDraft(String(reactionCount));
      return;
    }
    try {
      const result = await api("/api/admin/progress", {
        method: "PATCH",
        body: JSON.stringify({ count })
      }, token);
      setReactionCount(result.count);
      setProgressDraft(String(result.count));
      flash("success", "Progress berhasil disimpan.");
    } catch (err) {
      flash("error", err.message);
      setProgressDraft(String(reactionCount));
    }
  };


  const flash = (type,text) => {
    setNotice({type,text});
    setTimeout(()=>setNotice(null),5000);
  };

  const refresh = async (t=token) => {
    const me = await api("/api/me",{},t);
    setUser(me.user);
    setUsed(me.used || 0);
    setQuota(me);
    const ownOrders = await api("/api/orders",{},t);
    setUserOrders(ownOrders.orders || []);
    const h = await api("/api/history",{},t);
    setHistory(h.history);
  const progress = await api("/api/progress", {}, t);
  setReactionCount(progress.count);
  setProgressDraft(String(progress.count));
    if (me.user.role === "admin") {
      const a = await api("/api/admin/users",{},t);
      setUsers(a.users);
      const o = await api("/api/admin/orders",{},t);
      setOrders(o.orders);
    }
  };

  useEffect(()=>{
    if(token) refresh(token).catch(()=>{
      localStorage.removeItem("raf_token");
      setToken("");
    });
  },[token]);

  const submitAuth = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const data = await api(`/api/auth/${authMode}`,{
        method:"POST",
        body:JSON.stringify({email,password})
      });
      localStorage.setItem("raf_token",data.token);
      setToken(data.token);
      setUser(data.user);
      flash("success","Berhasil masuk ke RAFZHUY PANEL.");
    } catch(e) {
      flash("error",e.message);
    } finally {
      setBusy(false);
    }
  };

  // Ketik bebas (koma tidak dihapus lagi saat mengetik)
  const onEmojiTextChange = (value) => {
    setEmojiText(value);
    const { emojis: list, invalid } = parseEmojis(value);
    setSelectedEmojis(list.slice(0, MAX_EMOJIS));
    if (invalid.length) setEmojiError(`Emoji tidak didukung: ${invalid.join(" ")}`);
    else if (list.length > MAX_EMOJIS) setEmojiError(`Maksimal ${MAX_EMOJIS} emoji, sisanya diabaikan.`);
    else setEmojiError("");
  };

  // Rapikan tampilan input jadi "⚡,💙,🎉" saat keluar dari kolom
  const tidyEmojiText = () => {
    if (!emojiError) setEmojiText(selectedEmojis.join(","));
  };

  const toggleEmoji = (item) => {
    let next;
    if (selectedEmojis.includes(item)) {
      next = selectedEmojis.filter(x => x !== item);
    } else {
      if (selectedEmojis.length >= MAX_EMOJIS) {
        flash("error",`Maksimal ${MAX_EMOJIS} emoji saja.`);
        return;
      }
      next = [...selectedEmojis, item];
    }
    setSelectedEmojis(next);
    setEmojiText(next.join(","));
    setEmojiError("");
  };

  const send = async (e) => {
    e.preventDefault();
    if (busy) return;
    try {
      const parsed = new URL(channelUrl);
      if (!["whatsapp.com", "www.whatsapp.com"].includes(parsed.hostname) ||
          !parsed.pathname.startsWith("/channel/")) {
        throw new Error("Masukkan link WhatsApp Channel yang valid.");
      }

      const { emojis: list, invalid } = parseEmojis(emojiText);
      if (invalid.length) throw new Error(`Emoji tidak didukung: ${invalid.join(" ")}`);
      if (!list.length) throw new Error("Pilih minimal 1 emoji.");
      if (list.length > MAX_EMOJIS) throw new Error(`Maksimal ${MAX_EMOJIS} emoji.`);

      setBusy(true);
      const result = await api("/api/reaction", {
        method: "POST",
        timeoutMs: REACTION_TIMEOUT_MS,
        body: JSON.stringify({
          channelUrl,
          emojis: list // semua emoji ikut, server menggabungkan dengan koma
        })
      }, token);

      setSelectedEmojis(list);
      setEmojiText(list.join(","));
      flash("success", `${result.message || "Permintaan reaction berhasil."} (${(result.emojis || list).join(",")})`);
      refresh().catch(() => {});
    } catch (e) {
      flash("error", e.message || "Reaction gagal dikirim.");
    } finally {
      setBusy(false);
    }
  };

  const toggleVip = async (id,vip) => {
    try {
      await api(`/api/admin/users/${id}/vip`,{
        method:"PATCH",
        body:JSON.stringify({vip})
      },token);
      await refresh();
      flash("success","Status VIP diperbarui.");
    } catch(e) {
      flash("error",e.message);
    }
  };

  const createOrder = async (e) => {
    e.preventDefault();
    try {
      const result = await api("/api/orders", {
        method: "POST",
        body: JSON.stringify({ packageLimit, paymentNote })
      }, token);
      setPaymentNote("");
      flash("success", result.message);
      await refresh();
      setTab("buy");
    } catch (e) {
      flash("error", e.message);
    }
  };

  const reviewOrder = async (id, status) => {
    try {
      const result = await api(`/api/admin/orders/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status })
      }, token);
      flash("success", result.message);
      await refresh();
    } catch (e) {
      flash("error", e.message);
    }
  };

  const logout = () => {
    localStorage.removeItem("raf_token");
    setToken("");
    setUser(null);
    setHistory([]);
    setUsers([]);
  };

  if (!token || !user) {
    return (
      <main className="auth-shell">
        <div className="auth-art">
          <div className="bolt bolt-a">ϟ</div>
          <div className="bolt bolt-b">ϟ</div>
          <div className="auth-copy">
            <span className="eyebrow">HUNTER × HUNTER INSPIRED</span>
            <h1>MOVE LIKE<br/><em>LIGHTNING.</em></h1>
            <p>Kecepatan, presisi, dan kontrol dalam satu panel.</p>
          </div>
          <div className="auth-mark">KILLUA <span>EDITION</span></div>
        </div>

        <form className="auth-card" onSubmit={submitAuth}>
          <div className="brand-mini">
            <span className="brand-icon">ϟ</span>
            <div><b>RAFZHUY</b><small>PANEL / ELECTRIC DIVISION</small></div>
          </div>
          <div className="eyebrow">SECURE ACCESS</div>
          <h2>{authMode==="login"?"Welcome back.":"Create your access."}</h2>
          <p className="muted">Masuk ke sistem kontrol RAFZHUY.</p>

          <label>Email address</label>
          <input type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="nama@email.com" required/>

          <label>Password</label>
          <div className="password-wrap">
            <input type={showPass?"text":"password"} value={password} onChange={e=>setPassword(e.target.value)} placeholder="Minimal 8 karakter" minLength="8" required/>
            <button type="button" className="show-pass" onClick={()=>setShowPass(!showPass)}>{showPass?"HIDE":"SHOW"}</button>
          </div>

          <button className="primary full" disabled={busy}>
            {busy?"PLEASE WAIT…":authMode==="login"?"ENTER THE PANEL":"CREATE ACCOUNT"} <span>↗</span>
          </button>

          <div className="switch-auth">
            {authMode==="login"?"Belum punya akun?":"Sudah punya akun?"}
            <button type="button" onClick={()=>setAuthMode(authMode==="login"?"register":"login")}>
              {authMode==="login"?"Daftar":"Login"}
            </button>
          </div>
          <div className="auth-foot">ENCRYPTED SESSION <span>●</span> WHATSAPP CHANNEL READY</div>
        </form>
        {notice&&<div className={`toast ${notice.type}`}>{notice.text}</div>}
      </main>
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-icon">ϟ</span>
          <div><b>RAFZHUY</b><small>CONTROL CENTER</small></div>
        </div>

        <div className="side-label">WORKSPACE</div>
        <button className={`nav-item ${tab==="reaction"?"active":""}`} onClick={()=>setTab("reaction")}><span>ϟ</span> Channel Reaction</button>
        <button className={`nav-item ${tab==="history"?"active":""}`} onClick={()=>setTab("history")}><span>◷</span> Request History</button>
        <button className={`nav-item ${tab==="buy"?"active":""}`} onClick={()=>setTab("buy")}><span>＋</span> Beli Coin</button>

        {user.role==="admin"&&<>
          <div className="side-label">MANAGEMENT</div>
          <button className={`nav-item ${tab==="users"?"active":""}`} onClick={()=>setTab("users")}><span>♙</span> User Management</button>
          <button className={`nav-item ${tab==="orders"?"active":""}`} onClick={()=>setTab("orders")}><span>▤</span> Order Coin</button>
        </>}

        <div className="side-bottom">
          <div className="status-dot"></div>
          <div><b>CHANNEL MODE</b><small>MANUAL REACTION</small></div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div><span className="crumb">DASHBOARD</span><span className="slash"> / </span><span>{tab.toUpperCase()}</span></div>
          <div className="top-user">
            <span className="avatar">{user.email[0].toUpperCase()}</span>
            <div><b>{user.email}</b><small>{user.role==="admin"?"ADMINISTRATOR":user.vip?"VIP HUNTER":"FREE HUNTER"}</small></div>
            <button className="logout" onClick={logout}>LOG OUT ↗</button>
          </div>
        </header>

        <section className="welcome">
          <div>
            <div className="eyebrow"><span className="pulse"></span> ELECTRIC DIVISION / ONLINE</div>
            <h1>CONTROL THE<br/><em>CHARGE.</em></h1>
            <p>Selamat datang kembali, hunter. Pilih emoji dan buka postingan Channel WhatsApp.</p>
          </div>
          <div className="hero-sigil">ϟ<span>⚡</span></div>
          <div className="hero-code">K-04<br/>GODSPEED<br/>SYSTEM ACTIVE</div>
        </section>

        <section className="stats">
          <div className="stat">
            <small>ACCOUNT STATUS</small>
            <b className={user.vip?"vip-text":""}>{user.role==="admin"?"ADMIN":user.vip?"VIP MEMBER":"FREE MEMBER"}</b>
            <span>{user.vip?"UNLIMITED ACCESS":"STANDARD ACCESS"}</span>
          </div>
          <div className="stat">
            <small>DAILY REQUESTS</small>
            <b>{quota.unlimited?"∞":`${quota.freeRemaining || 0} gratis + ${quota.credits || 0} beli`}</b>
            <span>{quota.unlimited?"NO DAILY LIMIT":quota.freeActive?"FREE DAY "+quota.day+" / 4":"PURCHASE REQUIRED"}</span>
          </div>
        </section>

        <section className="panel reaction-challenge">
          <div className="panel-head">
            <div>
              <div className="eyebrow">COMMUNITY MISSION</div>
              <h2>2.000 Reaction Challenge</h2>
              <p className="muted">Target reaction asli postingan WhatsApp.</p>
            </div>
            <span className="panel-symbol">💙</span>
          </div>
          <div className="challenge-numbers">
            <b>{reactionCount.toLocaleString("id-ID")}</b>
            <span>/ 2.000 REACTIONS</span>
          </div>
          <div className="challenge-track">
            <div className="challenge-fill" style={{width: reactionProgress + "%"}}></div>
          </div>
          <div className="challenge-bottom">
            <span>{reactionProgress.toFixed(1)}% tercapai</span>
            <span>Sisa {Math.max(0,2000-reactionCount).toLocaleString("id-ID")}</span>
          </div>
          {user.role==="admin"&&
            <label className="challenge-update">
              Update jumlah reaction asli
              <input type="number" min="0" max="2000"
        value={progressDraft}
        onChange={e=>setProgressDraft(e.target.value)}
        onBlur={saveReactionCount}/>
            </label>
          }
        </section>

        {tab==="reaction"&&
          <section className="content-grid">
            <div className="panel form-panel">
              <div className="panel-head">
                <div>
                  <div className="eyebrow">OPERATION 01</div>
                  <h2>Channel Reaction</h2>
                  <p className="muted">Tempel link Channel, pilih hingga 4 emoji, lalu buka postingannya.</p>
                </div>
                <span className="panel-symbol">ϟ</span>
              </div>

              <form onSubmit={send}>
                <label>WHATSAPP CHANNEL / POST LINK</label>
                <input
                  type="url"
                  value={channelUrl}
                  onChange={e=>setChannelUrl(e.target.value)}
                  placeholder="https://whatsapp.com/channel/..."
                  required
                />
                <div className="hint">Tempel link Channel atau link postingan WhatsApp yang ingin dibuka.</div>

                <label>REACTIONS (PISAHKAN DENGAN KOMA)</label>
                <input
                  type="text"
                  value={emojiText}
                  onChange={e=>onEmojiTextChange(e.target.value)}
                  onBlur={tidyEmojiText}
                  placeholder="⚡,💙,🎉,💯"
                />
                <div className="hint" style={emojiError?{color:"#ff6b6b"}:undefined}>
                  {emojiError || `Terpilih ${selectedEmojis.length}/${MAX_EMOJIS}: ${selectedEmojis.join(",") || "-"} — pisahkan dengan koma.`}
                </div>
                <div className="emoji-grid">
                  {emojis.map(x=>
                    <button type="button" key={x} className={`emoji ${selectedEmojis.includes(x)?"selected":""}`} onClick={()=>toggleEmoji(x)}>{x}</button>
                  )}
                </div>

                <button className="primary full send-btn" disabled={busy||(!quota.unlimited&&(quota.freeRemaining||0)+(quota.credits||0)<=0)||selectedEmojis.length===0}>
                  {busy?`PROCESSING… ${elapsed}s`:"OPEN CHANNEL POST"} <span>ϟ</span>
                </button>
                <div className="notice-line">⚠ Panel mencatat request dan membuka WhatsApp. Lu tetap perlu mengetuk emoji sendiri pada postingan.</div>
              </form>
            </div>

            <div className="right-column">
              <div className="panel info-panel">
                <div className="eyebrow">SYSTEM GUIDE</div>
                <h3>How it works.</h3>
                <ol>
                  <li><b>Paste Channel link</b><span>Masukkan link Channel atau postingan WhatsApp.</span></li>
                  <li><b>Choose reactions</b><span>Pilih maksimal empat emoji, pisahkan dengan koma.</span></li>
                  <li><b>Open & react</b><span>WhatsApp terbuka. Ketuk postingan lalu pilih emoji secara manual.</span></li>
                </ol>
              </div>

              <div className="panel quota-panel">
                <div className="eyebrow">DAILY QUOTA</div>
                <div className="quota-number">{quota.unlimited?"∞":`${quota.freeRemaining || 0} gratis + ${quota.credits || 0} beli`}</div>
                <div className="quota-track"><i style={{width:quota.unlimited?"100%":`${Math.min(100,((quota.freeRemaining||0)+(quota.credits||0))/Math.max(1,3+(quota.credits||0))*100)}%`}}/></div>
                <p>{quota.unlimited?"Akses tanpa batas.":`${quota.freeRemaining || 0} limit gratis tersisa hari ini dan ${quota.credits || 0} limit pembelian.`}</p>
                {!quota.unlimited&&<span className="upgrade-tag">BELI LIMIT TAMBAHAN</span>}
              </div>
            </div>
          </section>
        }

        {tab==="history"&&
          <section className="panel table-panel">
            <div className="panel-head">
              <div><div className="eyebrow">ACTIVITY LOG</div><h2>Request History</h2></div>
            </div>
            {history.length?
              <div className="table-wrap">
                <table>
                  <thead><tr><th>CHANNEL LINK</th><th>EMOJIS</th><th>STATUS</th><th>DATE</th></tr></thead>
                  <tbody>{history.map((r,i)=>
                    <tr key={i}>
                      <td className="mono">{r.message_id}</td>
                      <td>{r.emoji}</td>
                      <td><span className={`state ${r.status}`}>{r.status==="ready"?"READY":r.status}</span></td>
                      <td>{new Date(r.created_at+"Z").toLocaleString()}</td>
                    </tr>
                  )}</tbody>
                </table>
              </div>
              :<div className="empty">Belum ada request.</div>
            }
          </section>
        }

        {tab==="buy"&&
          <section className="panel table-panel">
            <div className="panel-head">
              <div><div className="eyebrow">TOP UP COIN</div><h2>Beli Coin</h2></div>
            </div>

            <div className="panel quota-panel">
              <div className="eyebrow">PEMBAYARAN DANA</div>
              <h2>083898785200</h2>
              <button type="button" className="primary-btn" onClick={async () => {
                try {
                  await navigator.clipboard.writeText("083898785200");
                  flash("success", "Nomor DANA berhasil disalin.");
                } catch {
                  flash("error", "Gagal menyalin. Silakan salin nomor secara manual.");
                }
              }}>SALIN NOMOR DANA</button>
              <p>Transfer sesuai harga paket. Setelah transfer, masukkan nomor referensi atau catatan pembayaran di bawah.</p>
            </div>

            <form className="auth-form" onSubmit={createOrder}>
              <label>Pilih Paket Coin</label>
              <div className="coin-package-grid">
                {[[20,2000],[50,5000],[350,10000],[500,20000],[600,35000],[700,36000],[800,37000],[900,38000]].map(([coin,price]) => (
                  <button type="button" key={coin}
                    className={`coin-package ${packageLimit===coin?"selected":""}`}
                    onClick={()=>setPackageLimit(coin)}>
                    <strong>{coin} COIN</strong>
                    <span>Rp{price.toLocaleString("id-ID")}</span>
                  </button>
                ))}
              </div>
              <div className="panel quota-panel">
                <div className="eyebrow">RINGKASAN PESANAN</div>
                <h2>{packageLimit} COIN</h2>
                <p>Total pembayaran: <strong>Rp{({20:2000,50:5000,350:10000,500:20000,600:35000,700:36000,800:37000,900:38000}[packageLimit] || 0).toLocaleString("id-ID")}</strong></p>
              </div>
              <label>Catatan / Referensi Transfer</label>
              <input value={paymentNote} onChange={e=>setPaymentNote(e.target.value)} placeholder="Masukkan nomor referensi transfer" required minLength={3} maxLength={200}/>
              <button type="submit" className="primary-btn">Buat Pesanan</button>
            </form>

            <div className="panel-head"><div><div className="eyebrow">YOUR TRANSACTIONS</div><h2>Pesanan Saya</h2></div></div>
            {userOrders.length ? <div className="table-wrap">
              <table>
                <thead><tr><th>PAKET</th><th>HARGA</th><th>REFERENSI</th><th>STATUS</th></tr></thead>
                <tbody>{userOrders.map(o=>
                  <tr key={o.id}>
                    <td>{o.package_limit} Coin</td>
                    <td>Rp{o.price.toLocaleString("id-ID")}</td>
                    <td>{o.payment_note}</td>
                    <td><span className={`state ${o.status}`}>{o.status.toUpperCase()}</span></td>
                  </tr>
                )}</tbody>
              </table>
            </div> : <div className="empty">Belum ada pesanan.</div>}
          </section>
        }

        {tab==="orders"&&user.role==="admin"&&
          <section className="panel table-panel">
            <div className="panel-head">
              <div><div className="eyebrow">PAYMENT MANAGEMENT</div><h2>Order Coin</h2></div>
              <span className="admin-tag">ADMIN ONLY</span>
            </div>
            {orders.length ? <div className="table-wrap">
              <table>
                <thead><tr><th>EMAIL</th><th>PAKET</th><th>HARGA</th><th>REFERENSI</th><th>STATUS</th><th>ACTION</th></tr></thead>
                <tbody>{orders.map(o=>
                  <tr key={o.id}>
                    <td>{o.email}</td>
                    <td>{o.package_limit} Coin</td>
                    <td>Rp{o.price.toLocaleString("id-ID")}</td>
                    <td>{o.payment_note}</td>
                    <td>{o.status.toUpperCase()}</td>
                    <td>{o.status==="pending" ? <>
                      <button className="vip-toggle" onClick={()=>reviewOrder(o.id,"approved")}>SETUJUI</button>
                      <button className="vip-toggle" onClick={()=>reviewOrder(o.id,"rejected")}>TOLAK</button>
                    </> : "Selesai"}</td>
                  </tr>
                )}</tbody>
              </table>
            </div> : <div className="empty">Belum ada pesanan masuk.</div>}
          </section>
        }

        {tab==="users"&&user.role==="admin"&&
          <section className="panel table-panel">
            <div className="panel-head">
              <div><div className="eyebrow">ADMINISTRATION</div><h2>User Management</h2></div>
              <span className="admin-tag">ADMIN ONLY</span>
            </div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>EMAIL</th><th>ROLE</th><th>ACCESS</th><th>CREATED</th><th>ACTION</th></tr></thead>
                <tbody>{users.map(u=>
                  <tr key={u.id}>
                    <td>{u.email}</td><td>{u.role}</td><td>{u.vip?"VIP":"FREE"}</td><td>{u.created_at}</td>
                    <td>{u.role!=="admin"&&<button className="vip-toggle" onClick={()=>toggleVip(u.id,!u.vip)}>{u.vip?"REMOVE VIP":"GRANT VIP"}</button>}</td>
                  </tr>
                )}</tbody>
              </table>
            </div>
          </section>
        }

        <footer>RAFZHUY PANEL <span>×</span> KILLUA EDITION<small>BUILT FOR SPEED. POWERED BY PRECISION.</small></footer>
      </main>
      {notice&&<div className={`toast ${notice.type}`}>{notice.text}</div>}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App/>);

