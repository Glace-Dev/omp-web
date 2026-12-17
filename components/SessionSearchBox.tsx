"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { SessionSearchHit } from "@/lib/api-types";

interface Props {
  /** Open the session and jump to this message. */
  onSelect: (hit: SessionSearchHit) => void;
}

const DEBOUNCE_MS = 220;
const MIN_QUERY_CHARS = 2;
const MAX_VISIBLE = 8;

function formatWhen(timestamp: number | null): string | null {
  if (timestamp === null) return null;
  const date = new Date(timestamp);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  if (sameDay) return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/** The matched span, bolded, with the rest of the message elided around it. */
function HighlightedText({ hit }: { hit: SessionSearchHit }) {
  const range = hit.highlights[0];
  if (!range) return <>{hit.text}</>;
  // Keep the match visible: a long request would otherwise be truncated before
  // reaching the part the user searched for.
  const CONTEXT = 34;
  const start = Math.max(0, range.start - CONTEXT);
  const end = Math.min(hit.text.length, range.end + CONTEXT);
  return (
    <>
      {start > 0 ? "…" : ""}
      {hit.text.slice(start, range.start)}
      <mark className="session-search-hit">{hit.text.slice(range.start, range.end)}</mark>
      {hit.text.slice(range.end, end)}
      {end < hit.text.length ? "…" : ""}
    </>
  );
}

export function SessionSearchBox({ onSelect }: Props) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [searching, setSearching] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const requestIdRef = useRef(0);

  // Debounced search. The server keeps a warm index, so a query is a memory
  // scan; the debounce exists to avoid a request per keystroke, not for cost.
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < MIN_QUERY_CHARS) {
      setHits([]);
      setSearching(false);
      return;
    }
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setSearching(true);
    const timer = setTimeout(() => {
      fetch(`/api/sessions/search?q=${encodeURIComponent(trimmed)}`)
        .then((res) => res.json() as Promise<{ hits?: SessionSearchHit[] }>)
        .then((data) => {
          // A slower older request must not overwrite a newer result.
          if (requestIdRef.current !== requestId) return;
          setHits(data.hits ?? []);
          setActive(0);
        })
        .catch(() => {
          if (requestIdRef.current === requestId) setHits([]);
        })
        .finally(() => {
          if (requestIdRef.current === requestId) setSearching(false);
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  // Close on outside click, so the dropdown never strands the layout.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  const choose = useCallback((hit: SessionSearchHit) => {
    onSelect(hit);
    setOpen(false);
    setQuery("");
    setHits([]);
    inputRef.current?.blur();
  }, [onSelect]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      setOpen(false);
      setQuery("");
      return;
    }
    if (!open || hits.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => (index + 1) % hits.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => (index - 1 + hits.length) % hits.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const hit = hits[active];
      if (hit) choose(hit);
    }
  };

  const showDropdown = open && query.trim().length >= MIN_QUERY_CHARS;
  const visible = hits.slice(0, MAX_VISIBLE);

  return (
    <div className="session-search" ref={containerRef}>
      <span className="session-search-icon" aria-hidden="true">
        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <circle cx="6" cy="6" r="4.2" />
          <line x1="9.2" y1="9.2" x2="12.4" y2="12.4" />
        </svg>
      </span>
      <input
        ref={inputRef}
        type="search"
        className="session-search-input"
        value={query}
        placeholder={t("search.placeholder")}
        aria-label={t("search.placeholder")}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
      />
      {showDropdown && (
        <div className="session-search-dropdown" role="listbox" aria-label={t("search.results")}>
          {searching && <div className="session-search-empty">{t("search.searching")}</div>}
          {!searching && hits.length === 0 && (
            <div className="session-search-empty">{t("search.noResults")}</div>
          )}
          {!searching && visible.map((hit, index) => (
            <button
              key={`${hit.sessionId}:${hit.entryId}`}
              type="button"
              role="option"
              aria-selected={index === active}
              className={`session-search-result${index === active ? " is-active" : ""}`}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(hit)}
            >
              <span className="session-search-text">
                <HighlightedText hit={hit} />
              </span>
              <span className="session-search-meta">
                <span className="session-search-session" title={hit.sessionName || hit.cwd}>
                  {hit.sessionName || t("search.untitled")}
                </span>
                {hit.timestamp !== null && (
                  <span className="session-search-when">{formatWhen(hit.timestamp)}</span>
                )}
              </span>
            </button>
          ))}
          {!searching && hits.length > visible.length && (
            <div className="session-search-empty">
              {t("search.more", { count: hits.length - visible.length })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
