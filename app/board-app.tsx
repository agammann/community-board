"use client";
/* Full document navigation intentionally resets the per-board relay connection and device state. */
import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  ArrowLeft,
  Plus,
  MessageCircle,
  Link2,
  Check,
  LoaderCircle,
  RefreshCw,
  Globe2,
  KeyRound,
  ChevronDown,
  Terminal,
  CornerDownRight,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "../components/ui/dialog";
import {
  CATEGORIES,
  hex,
  secret,
  getPublicKey,
  newPool,
  makeBoard,
  parseBoard,
  makePost,
  publish,
  loadBoard,
  loadPosts,
  visiblePosts,
  mergeEvents,
  parseRecovery,
  RELAYS,
} from "../lib/nostr-board";
import type { Board, Post } from "../lib/nostr-board";
import type { Event } from "nostr-tools";
import { clearSentReplyDraft, updateReplyDraft } from "../lib/reply-drafts";
import type { ReplyDrafts } from "../lib/reply-drafts";
import { identityStatus, openIdentity, recoverLockedIdentity, replaceIdentity } from "../lib/browser-identity";
import type { IdentitySession } from "../lib/browser-identity";

type Recent = { id: string; name: string };
function parseRecent(raw: string | null): Recent[] {
  try {
    const entries: unknown = JSON.parse(raw || "[]");
    if (!Array.isArray(entries)) return [];
    return entries
      .filter(
        (entry) =>
          typeof entry?.id === "string" &&
          /^[a-f0-9]{64}$/.test(entry.id) &&
          typeof entry.name === "string" &&
          entry.name.trim().length > 0,
      )
      .slice(0, 12);
  } catch {
    return [];
  }
}
function remember(b: Board) {
  try {
    const old = parseRecent(localStorage.getItem("cb_recent"));
    localStorage.setItem(
      "cb_recent",
      JSON.stringify(
        [{ id: b.id, name: b.name }, ...old.filter((x) => x.id !== b.id)].slice(
          0,
          12,
        ),
      ),
    );
  } catch {}
}
function age(t: number) {
  const m = Math.max(0, Math.floor((Date.now() / 1000 - t) / 60));
  if (m < 1) return "Just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return new Date(t * 1000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}
function Logo() {
  return (
    <a className="brand" href="/" aria-label="Community Board home">
      <span className="brandmark">
        <span />
        <span />
        <span />
        <span />
      </span>
      <span>
        community<span className="brand-light">board</span>
      </span>
    </a>
  );
}
export default function BoardApp({ boardId }: { boardId?: string }) {
  const pool = useRef<ReturnType<typeof newPool> | null>(null);
  const key = useRef<Uint8Array | null>(null);
  const identitySession = useRef<IdentitySession | null>(null);
  const fragmentKey = useRef<{ boardId: string; key: Uint8Array } | null>(null);
  const events = useRef<Event[]>([]);
  const [board, setBoard] = useState<Board | null>(null),
    [posts, setPosts] = useState<Post[]>([]),
    [pubkey, setPubkey] = useState(""),
    [loading, setLoading] = useState(!!boardId),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [toast, setToast] = useState("");
  const [name, setName] = useState(""),
    [about, setAbout] = useState(""),
    [recent, setRecent] = useState<Recent[]>([]),
    [category, setCategory] = useState("All posts");
  const [compose, setCompose] = useState(false),
    [selected, setSelected] = useState<Post | null>(null),
    [help, setHelp] = useState(false),
    [share, setShare] = useState(false),
    [identityOpen, setIdentityOpen] = useState(false),
    [fragmentPrompt, setFragmentPrompt] = useState(false);
  const [identityMode, setIdentityMode] = useState<"locked" | "protect" | "new" | null>(null),
    [identityBusy, setIdentityBusy] = useState(false),
    [identityError, setIdentityError] = useState(""),
    [lockedRecovery, setLockedRecovery] = useState(false);
  const [title, setTitle] = useState(""),
    [body, setBody] = useState(""),
    [nickname, setNickname] = useState(""),
    [postCategory, setPostCategory] = useState("General"),
    [replyDrafts, setReplyDrafts] = useState<ReplyDrafts>({}),
    [copied, setCopied] = useState(false),
    [canLoadMore, setCanLoadMore] = useState(false),
    [relayConnections, setRelayConnections] = useState<string[]>([]);
  const reply = selected ? replyDrafts[selected.id] || "" : "";
  const notify = (s: string) => {
    setToast(s);
    setTimeout(() => setToast(""), 5000);
  };
  async function refresh(b = board, older = false) {
    if (!b || !pool.current) return;
    setLoading(true);
    setError("");
    try {
      const oldest = events.current.reduce(
        (m, e) => Math.min(m, e.created_at),
        Infinity,
      );
      const result = await loadPosts(
        pool.current,
        b,
        older && Number.isFinite(oldest) ? oldest - 1 : undefined,
      );
      // A relay can return a partial snapshot while live events arrive.
      events.current = mergeEvents(events.current, result.events);
      setPosts(visiblePosts(events.current, b));
      setCanLoadMore(result.events.length >= 200);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    // The browser can resolve the initial fragment before React renders the sample.
    if (location.hash !== "#sample-board" || window.scrollY !== 0) return;
    const sample = document.getElementById("sample-board");
    if (sample && sample.getBoundingClientRect().bottom > window.innerHeight)
      sample.scrollIntoView();
  }, []);
  useEffect(() => {
    key.current = null;
    identitySession.current = null;
    fragmentKey.current = null;
    pool.current = newPool();
    let active = true;
    try {
      // Restore browser-only history after hydration.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setRecent(parseRecent(localStorage.getItem("cb_recent")));
    } catch {}
    if (boardId) {
      (async () => {
        try {
          // A recovery fragment is untrusted until this device confirms the switch.
          const recovery = new URLSearchParams(location.hash.slice(1)).getAll(
            "key",
          );
          if (recovery.length) {
            history.replaceState(
              history.state,
              "",
              location.pathname + location.search,
            );
            if (recovery.length === 1) {
              try {
                fragmentKey.current = { boardId, key: secret(recovery[0]) };
              } catch {
                notify(
                  "That recovery link is invalid. Your identity was kept.",
                );
              }
            } else {
              notify("That recovery link is invalid. Your identity was kept.");
            }
          }
          const b = await loadBoard(pool.current!, boardId);
          if (!active) return;
          setBoard(b);
          setIdentityMode(identityStatus(localStorage, boardId));
          remember(b);
          await refresh(b);
        } catch (e) {
          if (active) {
            setError((e as Error).message);
            setLoading(false);
          }
        }
      })();
    }
    return () => {
      active = false;
      pool.current?.destroy();
    };
    // This connection belongs to the current board route.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId]);
  useEffect(() => {
    if (!board || !pool.current) return;
    const current = pool.current;
    const sub = current.subscribe(
      RELAYS,
      {
        kinds: [1],
        "#e": [board.id],
        since: Math.floor(Date.now() / 1000) - 2,
      },
      {
        onevent(e) {
          if (!events.current.some((x) => x.id === e.id)) {
            events.current = mergeEvents(events.current, [e]).slice(0, 1000);
            setPosts(visiblePosts(events.current, board));
          }
        },
      },
    );
    return () => {
      sub.close();
    };
  }, [board]);
  useEffect(() => {
    if (!board) return;
    const check = () => {
      const connected = Array.from(pool.current?.listConnectionStatus() || [])
        .filter(([, v]) => v)
        .map(([url]) => url.replace(/\/$/, ""));
      setRelayConnections(connected);
    };
    check();
    const timer = setInterval(check, 5000);
    return () => clearInterval(timer);
  }, [board]);
  function activateIdentity(session: IdentitySession) {
    identitySession.current = session;
    key.current = session.key;
    setPubkey(getPublicKey(session.key));
    setIdentityMode(null);
    setLockedRecovery(false);
    if (fragmentKey.current?.boardId === session.boardId) {
      if (hex(fragmentKey.current.key) === hex(session.key)) fragmentKey.current = null;
      else setFragmentPrompt(true);
    }
  }
  async function unlockIdentity(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!boardId) return;
    const form = e.currentTarget;
    const passphrase = (form.elements.namedItem("identity-passphrase") as HTMLInputElement).value;
    const confirm = (form.elements.namedItem("identity-confirm") as HTMLInputElement | null)?.value;
    if (identityMode !== "locked" && passphrase !== confirm) {
      setIdentityError("Passphrases do not match.");
      return;
    }
    setIdentityBusy(true);
    setIdentityError("");
    try {
      const session = await openIdentity(localStorage, boardId, passphrase);
      activateIdentity(session);
    } catch (error) {
      setIdentityError((error as Error).message);
    } finally {
      (form.elements.namedItem("identity-passphrase") as HTMLInputElement).value = "";
      const confirmation = form.elements.namedItem("identity-confirm") as HTMLInputElement | null;
      if (confirmation) confirmation.value = "";
      setIdentityBusy(false);
    }
  }
  async function restoreLockedIdentity(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!boardId) return;
    const form = e.currentTarget;
    const passphrase = (form.elements.namedItem("identity-passphrase") as HTMLInputElement).value;
    const confirm = (form.elements.namedItem("identity-confirm") as HTMLInputElement).value;
    const file = (form.elements.namedItem("locked-recovery-file") as HTMLInputElement).files?.[0];
    if (passphrase !== confirm) {
      setIdentityError("Passphrases do not match.");
      return;
    }
    setIdentityBusy(true);
    setIdentityError("");
    try {
      if (!file || file.size > 4096) throw Error("Choose a valid recovery file.");
      const recovered = parseRecovery(JSON.parse(await file.text()), boardId);
      const session = await recoverLockedIdentity(localStorage, boardId, passphrase, recovered);
      activateIdentity(session);
    } catch (error) {
      setIdentityError("Could not restore this board’s identity. Check the recovery file and passphrase.");
      if ((error as Error).message.includes("older identity"))
        setIdentityError((error as Error).message);
    } finally {
      (form.elements.namedItem("identity-passphrase") as HTMLInputElement).value = "";
      (form.elements.namedItem("identity-confirm") as HTMLInputElement).value = "";
      (form.elements.namedItem("locked-recovery-file") as HTMLInputElement).value = "";
      setIdentityBusy(false);
    }
  }
  async function create(e: React.FormEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const passphrase = (form.elements.namedItem("create-passphrase") as HTMLInputElement).value;
    const confirm = (form.elements.namedItem("create-confirm") as HTMLInputElement).value;
    if (passphrase !== confirm) {
      setError("Passphrases do not match.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const k = secret();
      const event = makeBoard(name, about, k);
      await openIdentity(localStorage, event.id, passphrase, k);
      await publish(pool.current!, event);
      remember(parseBoard(event));
      location.assign(`/b/${event.id}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      (form.elements.namedItem("create-passphrase") as HTMLInputElement).value = "";
      (form.elements.namedItem("create-confirm") as HTMLInputElement).value = "";
    }
  }
  async function post(e: React.FormEvent) {
    e.preventDefault();
    if (!board || !key.current) return;
    setBusy(true);
    setError("");
    try {
      const event = makePost(board, body, key.current, {
        title,
        nickname,
        category: postCategory,
      });
      await publish(pool.current!, event);
      if (!events.current.some((x) => x.id === event.id))
        events.current.unshift(event);
      setPosts(visiblePosts(events.current, board));
      setCompose(false);
      setTitle("");
      setBody("");
      notify("Your post is on the board.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function sendReply(e: React.FormEvent) {
    e.preventDefault();
    if (!board || !key.current || !selected) return;
    const postId = selected.id;
    setBusy(true);
    setError("");
    try {
      const event = makePost(board, reply, key.current, {
        nickname,
        parent: selected,
      });
      await publish(pool.current!, event);
      if (!events.current.some((x) => x.id === event.id))
        events.current.unshift(event);
      setPosts(visiblePosts(events.current, board));
      setReplyDrafts((drafts) => clearSentReplyDraft(drafts, postId, reply));
      notify("Reply posted.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      notify("Select the link and copy it from the field.");
    }
  }
  function recovery() {
    if (!key.current || !board) return;
    const blob = new Blob(
      [
        JSON.stringify(
          {
            board: location.origin + `/b/${board.id}`,
            key: hex(key.current),
            note: "Private recovery key. Keep this file to restore your identity on this board.",
          },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "community-board-recovery.json";
    a.click();
    URL.revokeObjectURL(a.href);
    notify("Recovery file downloaded. Keep it private.");
  }
  async function restore(file: File) {
    setError("");
    try {
      if (file.size > 4096) throw Error("That is not a recovery file.");
      const data = JSON.parse(await file.text());
      if (!board) throw Error("Open a board before restoring a recovery file.");
      const k = parseRecovery(data, board.id);
      if (!identitySession.current) throw Error("Unlock this board before restoring an identity.");
      await replaceIdentity(localStorage, identitySession.current, k);
      key.current = k;
      setPubkey(getPublicKey(k));
      setIdentityOpen(false);
      notify("Your identity has been restored.");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function dismissFragmentRecovery() {
    fragmentKey.current = null;
    setFragmentPrompt(false);
  }
  async function confirmFragmentRecovery() {
    const recovery = fragmentKey.current;
    if (!board || !recovery || recovery.boardId !== board.id) return;
    try {
      if (!identitySession.current) throw Error("Unlock this board before restoring an identity.");
      await replaceIdentity(localStorage, identitySession.current, recovery.key);
      key.current = recovery.key;
      setPubkey(getPublicKey(recovery.key));
      dismissFragmentRecovery();
      notify("Your identity has been restored.");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const owner = board?.pubkey === pubkey;
  const roots = posts.filter((p) => !p.parent);
  const filtered = roots.filter(
    (p) => category === "All posts" || p.category === category,
  );
  const shareUrl =
    typeof location !== "undefined" && board
      ? location.origin + `/b/${board.id}`
      : "";
  return (
    <div className="site-shell">
      <header className="site-header">
        <Logo />
        <nav>
          <button className="text-button" onClick={() => setHelp(true)}>
            How it works
          </button>
          <a className="text-button desktop" href="/connect">
            <Terminal size={16} /> Connect an assistant
          </a>
          {boardId ? (
            <a className="button small" href="/">
              <Plus size={16} /> New board
            </a>
          ) : (
            <span className="header-note">A space for your people.</span>
          )}
        </nav>
      </header>
      {!boardId ? (
        <main className="create-layout">
          <section className="create-intro">
            <a className="button small mb-4" href="#sample-board">
              View read-only sample <ChevronDown size={16} />
            </a>
            <span className="eyebrow">
              <span className="tiny-square" /> A LITTLE SPACE FOR YOUR PEOPLE
            </span>
            <h1>
              Good things <br />
              start with <br />
              <span>a shared space.</span>
            </h1>
            <p className="intro-copy">
              Create a space for your group in seconds.
              <br />
              Share one link. Anyone can participate.
            </p>
            <section
              id="sample-board"
              className="sample-board scroll-mt-3"
              aria-labelledby="sample-title"
              tabIndex={-1}
            >
              <p className="sample-label">Read-only sample · Nothing is published</p>
              <h2 id="sample-title">The weekend crew</h2>
              <article>
                <span className="category category-question">Question</span> Mira
                <h3>Who can bring a picnic blanket?</h3>
                <p>Let’s meet by the pond at noon on Saturday.</p>
                <details>
                  <summary>1 reply</summary>
                  <p><strong>Jules</strong> I’ll bring two!</p>
                </details>
              </article>
              <h3>Recover your board identity</h3>
              <p>
                On your own board, choose <strong>Manage this device → Save recovery file</strong>.
                Keep the file private. It contains your signing key and restores
                only your identity on that board. It doesn’t back up posts or replies.
              </p>
              <p>
                Anyone can read a real board’s name, description, posts and replies
                on public Nostr relays, even without the board link.
              </p>
            </section>
          </section>
          <section className="create-panel">
            <div className="panel-heading">
              <span className="eyebrow">01 / MAKE IT YOURS</span>
              <span className="subtle">Ready in a moment</span>
            </div>
            <h2>Create your board</h2>
            <p className="subtle">
              <strong>Anyone can read this board.</strong> Creating it sends its name and description to public Nostr relays, even on localhost. Posts and replies are public too. Leave out private details.
            </p>
            <form onSubmit={create}>
              <label htmlFor="board-name">Board name</label>
              <input
                id="board-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. The weekend crew"
                required
                maxLength={70}
                autoComplete="off"
              />
              <label htmlFor="board-about">
                What’s this space for?{" "}
                <span className="optional">Optional</span>
              </label>
              <textarea
                id="board-about"
                value={about}
                onChange={(e) => setAbout(e.target.value)}
                placeholder="Plans, ideas, questions, or a little bit of everything."
                rows={3}
                maxLength={280}
              />
              <label htmlFor="create-passphrase">Device passphrase</label>
              <input
                id="create-passphrase"
                name="create-passphrase"
                type="password"
                minLength={12}
                maxLength={1024}
                required
                autoComplete="new-password"
              />
              <label htmlFor="create-confirm">Confirm passphrase</label>
              <input
                id="create-confirm"
                name="create-confirm"
                type="password"
                minLength={12}
                maxLength={1024}
                required
                autoComplete="new-password"
              />
              <p className="subtle">Use at least 12 characters. Your passphrase unlocks your identity in this browser. After unlocking, choose Manage this device → Save recovery file. Keep the file private. You’ll need it to restore your identity if you forget the passphrase, switch devices or clear browser data.</p>
              <div className="starter-label">NEED A STARTING POINT?</div>
              <div className="suggestions">
                {["Our neighborhood", "The weekend crew", "Study group"].map(
                  (n) => (
                    <button key={n} type="button" onClick={() => setName(n)}>
                      {n}
                    </button>
                  ),
                )}
              </div>
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              <button
                className="button primary create-button"
                disabled={busy || !name.trim()}
              >
                {busy ? (
                  <>
                    <LoaderCircle className="spin" size={18} /> Creating your
                    board…
                  </>
                ) : (
                  <>
                    Create board <ArrowUpRight size={20} />
                  </>
                )}
              </button>
              <p className="form-note">
                <Globe2 size={14} /> Share your link when you’re ready.
              </p>
            </form>
            <div className="panel-foot">
              <span>One link brings everyone in.</span>
              <Link2 size={19} />
            </div>
          </section>
          {recent.length > 0 && (
            <section className="recent">
              <h3>On this device</h3>
              <div>
                {recent.map((r) => (
                  <a key={r.id} href={`/b/${r.id}`}>
                    {r.name}
                    <ArrowUpRight size={16} />
                  </a>
                ))}
              </div>
            </section>
          )}
        </main>
      ) : (
        <main className="board-main">
          <a className="back-link" href="/">
            <ArrowLeft size={15} /> Your spaces
          </a>
          {!board ? (
            <div className="loading-board">
              {loading ? (
                <>
                  <LoaderCircle className="spin" size={28} />
                  <h2>Opening your board</h2>
                  <p>Connecting to the conversation…</p>
                </>
              ) : (
                <>
                  <h2>We couldn’t open that board</h2>
                  <p className="error" role="alert">
                    {error}
                  </p>
                  <button className="button" onClick={() => location.reload()}>
                    Try again
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              <section className="board-heading">
                <div>
                  <span className="eyebrow">
                    YOUR SHARED SPACE{" "}
                    {owner && (
                      <span className="owner-tag">You created this board</span>
                    )}
                  </span>
                  <h1>{board.name}</h1>
                  {board.about !== board.name && <p>{board.about}</p>}
                </div>
                <div className="board-actions">
                  <button className="button" onClick={() => setShare(true)}>
                    <Link2 size={17} /> Share board
                  </button>
                  <button
                    className="button primary"
                    onClick={() => {
                      setError("");
                      setCompose(true);
                    }}
                  >
                    <Plus size={18} /> Write a post
                  </button>
                </div>
              </section>
              <div className="board-toolbar">
                <div className="filters" aria-label="Filter posts">
                  {["All posts", ...CATEGORIES].map((c) => (
                    <button
                      key={c}
                      aria-pressed={category === c}
                      className={category === c ? "active" : ""}
                      onClick={() => setCategory(c)}
                    >
                      {c}
                      {c === "All posts" && <span>{roots.length}</span>}
                    </button>
                  ))}
                </div>
                <button
                  className="icon-button"
                  onClick={() => refresh()}
                  disabled={loading}
                  aria-label="Refresh board"
                >
                  <RefreshCw className={loading ? "spin" : ""} size={18} />
                </button>
              </div>
              {error && !compose && !selected && !identityOpen && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              <div className="board-body">
                <section className="post-list" aria-label="Posts">
                  {!filtered.length ? (
                    <div className="empty-state">
                      <MessageCircle size={38} strokeWidth={1.3} />
                      <h2>
                        {loading
                          ? "Gathering the conversation…"
                          : roots.length
                            ? "Nothing in this category yet."
                            : "A fresh space. Make yourself at home."}
                      </h2>
                      <p>
                        {roots.length
                          ? "Start a conversation here."
                          : "Ask a question, share an idea, or just say hello."}
                      </p>
                      {!loading && (
                        <button
                          className="button primary"
                          onClick={() => setCompose(true)}
                        >
                          <Plus size={16} /> Write the first post
                        </button>
                      )}
                    </div>
                  ) : (
                    filtered.map((p) => (
                      <article key={p.id} className="post-card">
                        <div className="post-top">
                          <span
                            className={`category category-${p.category.toLowerCase()}`}
                          >
                            {p.category}
                          </span>
                          <span className="post-time">{age(p.created_at)}</span>
                        </div>
                        <button
                          className="post-content"
                          onClick={() => {
                            setError("");
                            setSelected(p);
                          }}
                        >
                          {p.title && <h2>{p.title}</h2>}
                          <p>{p.body}</p>
                        </button>
                        <div className="post-bottom">
                          <span className="author">
                            <span className="avatar">
                              {p.nickname.slice(0, 1).toUpperCase()}
                            </span>
                            {p.nickname}
                            {p.pubkey === pubkey && (
                              <span className="you">you</span>
                            )}
                          </span>
                          <div>
                            <button
                              className="text-button"
                              onClick={() => {
                                setError("");
                                setSelected(p);
                              }}
                            >
                              <MessageCircle size={16} />
                              {posts.filter((r) => r.parent === p.id).length ||
                                "Reply"}
                            </button>
                          </div>
                        </div>
                      </article>
                    ))
                  )}
                  {canLoadMore && (
                    <button
                      className="button load-more"
                      disabled={loading}
                      onClick={() => refresh(board, true)}
                    >
                      <ChevronDown size={16} /> Load older posts
                    </button>
                  )}
                </section>
                <aside className="board-sidebar">
                  <div className="welcome-card">
                    <span className="eyebrow">EVERYONE’S WELCOME</span>
                    <h3>
                      A board is better
                      <br />
                      with your people.
                    </h3>
                    <p>
                      Send the link to your group. They can read, post, and
                      reply right away.
                    </p>
                    <button
                      className="text-button"
                      onClick={() => setShare(true)}
                    >
                      Share the invitation <ArrowUpRight size={16} />
                    </button>
                  </div>
                  <div className="identity-summary">
                    <KeyRound size={18} />
                    <div>
                      <strong>This device</strong>
                      <p>
                        {owner
                          ? "Board creator on this device."
                          : "Your key is encrypted in this browser."}
                      </p>
                      <button
                        className="text-button"
                        onClick={() => {
                          setError("");
                          setIdentityOpen(true);
                        }}
                      >
                        Manage this device <ArrowUpRight size={14} />
                      </button>
                    </div>
                  </div>
                  <details className="relay-status">
                    <summary>
                      {relayConnections.length} of {RELAYS.length} relays
                      connected
                    </summary>
                    {RELAYS.map((url) => (
                      <p key={url}>
                        {url.replace("wss://", "")} ·{" "}
                        {relayConnections.includes(url)
                          ? "Connected"
                          : "Offline"}
                      </p>
                    ))}
                  </details>
                  <p className="side-note">
                    Be kind. Stay on topic.
                    <br />
                    Make room for everyone.
                  </p>
                </aside>
              </div>
            </>
          )}
        </main>
      )}
      <footer>
        <span>Small space. Open possibilities.</span>
        <button onClick={() => setHelp(true)}>
          Built on Nostr <ArrowUpRight size={13} />
        </button>
      </footer>
      {toast && (
        <div className="toast" role="status">
          <Check size={18} />
          {toast}
        </div>
      )}
      <Dialog
        open={compose}
        onOpenChange={(v) => {
          if (!busy) setCompose(v);
        }}
      >
        <DialogContent className="cb-dialog">
          <DialogTitle>Something to share?</DialogTitle>
          <DialogDescription>
            Leave a thought, a question, or an invitation for your group.
          </DialogDescription>
          <form onSubmit={post}>
            <div className="compose-categories">
              {CATEGORIES.map((c) => (
                <button
                  type="button"
                  key={c}
                  disabled={busy}
                  className={postCategory === c ? "active" : ""}
                  aria-pressed={postCategory === c}
                  onClick={() => setPostCategory(c)}
                >
                  {c}
                </button>
              ))}
            </div>
            <label htmlFor="post-title">
              Title <span className="optional">Optional</span>
            </label>
            <input
              id="post-title"
              disabled={busy}
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Give your post a little context"
            />
            <label htmlFor="post-body">Your post</label>
            <textarea
              id="post-body"
              disabled={busy}
              maxLength={4000}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="What’s on your mind?"
              rows={5}
              required
            />
            <label htmlFor="post-nickname">
              Nickname <span className="optional">Optional</span>
            </label>
            <input
              id="post-nickname"
              disabled={busy}
              maxLength={32}
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="Guest"
            />
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <button
              className="button primary full"
              disabled={busy || !body.trim()}
            >
              {busy ? (
                <LoaderCircle size={17} className="spin" />
              ) : (
                <Plus size={17} />
              )}{" "}
              {busy ? "Posting…" : "Post to board"}
            </button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!selected}
        onOpenChange={(v) => {
          if (!v && !busy) setSelected(null);
        }}
      >
        <DialogContent className="cb-dialog thread-dialog">
          <DialogTitle>{selected?.title || "Conversation"}</DialogTitle>
          <DialogDescription>
            {selected?.nickname} · {selected && age(selected.created_at)}
          </DialogDescription>
          <p className="thread-body">{selected?.body}</p>
          <div className="replies">
            {posts
              .filter((p) => p.parent === selected?.id)
              .sort((a, b) => a.created_at - b.created_at)
              .map((p) => (
                <div className="reply" key={p.id}>
                  <CornerDownRight size={16} />
                  <div>
                    <strong>{p.nickname}</strong>
                    <span className="post-time">{age(p.created_at)}</span>
                    <p>{p.body}</p>
                  </div>
                </div>
              ))}
          </div>
          <form onSubmit={sendReply}>
            <label htmlFor="reply">Add a reply</label>
            <textarea
              id="reply"
              value={reply}
              onChange={(e) => {
                if (!selected) return;
                const postId = selected.id;
                const value = e.target.value;
                setReplyDrafts((drafts) => updateReplyDraft(drafts, postId, value));
              }}
              maxLength={4000}
              rows={3}
              required
              placeholder="Keep the conversation going…"
            />
            <label htmlFor="reply-nickname">
              Nickname <span className="optional">Optional</span>
            </label>
            <input
              id="reply-nickname"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              maxLength={32}
              placeholder="Guest"
            />
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <button
              className="button primary full"
              disabled={busy || !reply.trim()}
            >
              {busy ? "Posting…" : "Post reply"}
            </button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={share} onOpenChange={setShare}>
        <DialogContent className="cb-dialog">
          <DialogTitle>Bring your people in.</DialogTitle>
          <DialogDescription>
            Anyone with this link can join the conversation.
          </DialogDescription>
          <label htmlFor="share-link">Board link</label>
          <input
            id="share-link"
            readOnly
            value={shareUrl}
            onFocus={(e) => e.currentTarget.select()}
          />
          <button
            className="button primary full"
            onClick={() => copy(shareUrl)}
          >
            {copied ? <Check size={17} /> : <Link2 size={17} />}{" "}
            {copied ? "Link copied" : "Copy invitation link"}
          </button>
          {typeof navigator !== "undefined" && !!navigator.share && (
            <button
              className="button full"
              onClick={() =>
                navigator
                  .share({ title: board?.name, url: shareUrl })
                  .catch(() => {})
              }
            >
              Share with an app
            </button>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={identityMode !== null} onOpenChange={() => {}}>
        <DialogContent
          className="cb-dialog"
          showCloseButton={false}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <DialogTitle>
            {lockedRecovery ? "Restore this board’s identity" : identityMode === "locked" ? "Unlock this board’s identity" :
              identityMode === "protect" ? "Protect your saved identity" : "Create your identity"}
          </DialogTitle>
          <DialogDescription>
            {lockedRecovery
              ? "A recovery file can replace the locked identity on this device. If it holds a different key, the old identity cannot be recovered without its passphrase or another backup."
              : identityMode === "locked"
              ? "Enter your device passphrase to sign posts and replies. Your saved key is encrypted in this browser."
              : identityMode === "protect"
                ? "This browser has an older unprotected identity. Choose a passphrase to encrypt it without changing who you are on this board."
                : "Choose a passphrase for this board’s new signing identity. You will enter it again when you return."}
          </DialogDescription>
          <form onSubmit={lockedRecovery ? restoreLockedIdentity : unlockIdentity}>
            <label htmlFor="identity-passphrase">Device passphrase</label>
            <input
              id="identity-passphrase"
              name="identity-passphrase"
              type="password"
              minLength={identityMode === "locked" && !lockedRecovery ? undefined : 12}
              maxLength={1024}
              autoComplete={identityMode === "locked" && !lockedRecovery ? "current-password" : "new-password"}
              required
            />
            {(identityMode !== "locked" || lockedRecovery) && (
              <>
                <label htmlFor="identity-confirm">Confirm passphrase</label>
                <input
                  id="identity-confirm"
                  name="identity-confirm"
                  type="password"
                  minLength={12}
                  maxLength={1024}
                  autoComplete="new-password"
                  required
                />
              </>
            )}
            {lockedRecovery && (
              <>
                <label htmlFor="locked-recovery-file">Recovery file</label>
                <input id="locked-recovery-file" name="locked-recovery-file" type="file" accept="application/json,.json" required />
                <label><input type="checkbox" required /> I understand this can replace the old identity on this device.</label>
              </>
            )}
            {identityError && <p className="error" role="alert">{identityError}</p>}
            <button className="button primary full" disabled={identityBusy}>
              {identityBusy ? "Working…" : lockedRecovery ? "Restore identity" : identityMode === "locked" ? "Unlock identity" : "Protect identity"}
            </button>
          </form>
          {identityMode === "locked" && (
            <button className="text-button" onClick={() => { setIdentityError(""); setLockedRecovery(!lockedRecovery); }}>
              {lockedRecovery ? "Use passphrase instead" : "Forgot passphrase? Use a recovery file"}
            </button>
          )}
          <p>Keep your passphrase and recovery file private. Without either one, this identity cannot be recovered.</p>
        </DialogContent>
      </Dialog>
      <Dialog
        open={fragmentPrompt}
        onOpenChange={(open) => {
          if (!open) dismissFragmentRecovery();
        }}
      >
        <DialogContent className="cb-dialog">
          <DialogTitle>Use the identity from this recovery link?</DialogTitle>
          <DialogDescription>
            This link contains a different signing identity for this board.
            Using it will replace the one saved on this device. Save your
            current identity first if you want to use it again.
          </DialogDescription>
          <button className="button full" onClick={recovery}>
            Save current identity
          </button>
          <button className="button full" onClick={dismissFragmentRecovery}>
            Keep this device’s identity
          </button>
          <button
            className="button primary full"
            onClick={confirmFragmentRecovery}
          >
            Use recovery identity
          </button>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={identityOpen} onOpenChange={setIdentityOpen}>
        <DialogContent className="cb-dialog">
          <DialogTitle>Your identity, on this device.</DialogTitle>
          <DialogDescription>
            Each board has its own signing key encrypted with your device passphrase in this browser.
          </DialogDescription>
          <p>
            Save a recovery file to keep access if you change devices or clear
            your browser data. Keep it private.
          </p>
          <button className="button primary full" onClick={recovery}>
            <KeyRound size={16} /> Save recovery file
          </button>
          <label className="file-label">
            Restore from a recovery file
            <input
              type="file"
              accept="application/json,.json"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void restore(file);
              }}
            />
          </label>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={help} onOpenChange={setHelp}>
        <DialogContent className="cb-dialog">
          <DialogTitle>One link. Your whole group.</DialogTitle>
          <DialogDescription>
            A simple public noticeboard that lives on Nostr.
          </DialogDescription>
          <ol className="how-list">
            <li>
              <strong>Name your space.</strong>
              <p>Create a board for any group, place, or occasion.</p>
            </li>
            <li>
              <strong>Share the link.</strong>
              <p>Anyone can open it, write a post, and reply.</p>
            </li>
            <li>
              <strong>Make yourself at home.</strong>
              <p>Write a post, ask a question, or join a conversation.</p>
            </li>
          </ol>
          <p className="help-note">
            Posts are public Nostr events. Relays distribute and store them.
          </p>
          <a className="button full" href="/connect">
            <Terminal size={17} /> Use with an assistant
          </a>
        </DialogContent>
      </Dialog>
    </div>
  );
}
