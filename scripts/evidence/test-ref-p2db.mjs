// Independent test-side reference model for W1 v3 predicate and value-shape rules.
// Depends only on grammar raw lists and tokenizer boundary function passed in;
// fold, inflection/gerund, closed sets, metas and group math are implemented independently.
export function createRefP2Db(grammarLists, tokenizeFn) {
  const RAW = grammarLists;
  const CATS = Object.keys(RAW);
  const VERB_CATS = ['enAssertVerbs', 'enReportVerbs', 'enPerception', 'enHedge', 'enAuxDo', 'enDirectiveVerb', 'enDirectiveFrame'];
  function refFold(s) {
    return s.normalize('NFKC').normalize('NFKD').toLowerCase().replace(/[\p{M}\p{Cf}\uFE0E\uFE0F_'’‘`.\u02bc\u2032·・\-\u2010-\u2015\u2212\s]/gu, '');
  }
  const singleCatsMap = new Map();
  const singleSet = new Set();
  const allSet = new Set();
  for (const c of CATS) {
    for (const e of RAW[c]) {
      const f = refFold(e);
      if (f) allSet.add(f);
      if (!/\s/u.test(e) && f) {
        singleSet.add(f);
        if (!singleCatsMap.has(f)) singleCatsMap.set(f, new Set());
        singleCatsMap.get(f).add(c);
      }
    }
  }
  function refInf(f) {
    if (f.length < 3) return false;
    const stems = [];
    if (f.endsWith('s')) stems.push(f.slice(0, -1));
    if (f.endsWith('es')) stems.push(f.slice(0, -2));
    if (f.endsWith('ed')) {
      const b = f.slice(0, -2);
      stems.push(b, b + 'e');
      if (b.length > 2 && b[b.length - 1] === b[b.length - 2]) stems.push(b.slice(0, -1));
    }
    for (const st of stems) for (const c of VERB_CATS) if (RAW[c].includes(st)) return true;
    return false;
  }
  function refGer(f) {
    if (!f.endsWith('ing') || f.length < 5) return false;
    const b = f.slice(0, -3);
    const stems = [b, b + 'e'];
    if (b.length > 2 && b[b.length - 1] === b[b.length - 2]) stems.push(b.slice(0, -1));
    for (const st of stems) for (const c of VERB_CATS) if (RAW[c].includes(st)) return true;
    return false;
  }
  const refIsClosedSingle = (f) => Boolean(f) && (singleSet.has(f) || refInf(f) || refGer(f));
  const refIsClosedAny = (f) => Boolean(f) && (allSet.has(f) || refInf(f) || refGer(f));
  function refIsPronOnly(f) {
    if (!f || refInf(f) || refGer(f) || !singleSet.has(f)) return false;
    return [...singleCatsMap.get(f)].every((c) => c === 'enFirstPerson' || c === 'enPronOther');
  }
  const isOneLetterPron1 = (f) => RAW.enFirstPerson.some((w) => Array.from(w).length === 1 && refFold(w) === f);
  const isLeadingDet = (f) => RAW.enDet.some((w) => refFold(w) === f) && !['it', 'them', 'this', 'these', 'those'].includes(f);
  const isEnDet = (f) => RAW.enDet.some((w) => refFold(w) === f);
  const isAllowedTo = (f) => RAW.enDirectiveMarkers.some((w) => refFold(w) === f) && RAW.enAttributionPreps.some((p) => refFold(p) === f);
  const isAuxDo = (f) => RAW.enAuxDo.some((w) => refFold(w) === f);

  const SEG_SPLIT_RE = /(?<=[\p{Ll}\p{Nd}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{Nd})(?=\p{L})|(?<=\p{L})(?=\p{Nd})/u;
  const SEG_CHUNK_RE = /[-_'’‘`.\u02bc\u2032·・\uFF0D\u2010-\u2015\u2212]+/u;
  const segSplit = (s) => s.split(SEG_SPLIT_RE).filter(Boolean);
  const isPascalSeg = (seg) => /^\d+$/u.test(seg) || /^\p{Lu}[\p{Ll}\p{Lo}\p{Lm}\p{Nd}]+$/u.test(seg) || /^\p{Lu}{2,}$/u.test(seg);
  const isSingleUpper = (seg) => seg.length === 1 && /^\p{Lu}$/u.test(seg);

  function refPossessive(text) {
    if (!/['’‘\u02bc\u2032`]/u.test(text)) return false;
    const cleaned = text.normalize('NFKC').normalize('NFKD').toLowerCase()
      .replace(/[\p{M}\p{Cf}\uFE0E\uFE0F]/gu, '').replace(/[’‘`´\u02bc\u2032]/gu, "'");
    return /'\s*s(?![\p{L}\p{N}])/u.test(cleaned) || /n'\s*t(?!\p{L})/u.test(cleaned);
  }

  function refMetasOf(tokens) {
    return tokens.map((t, idx) => {
      const folded = refFold(t.norm);
      const isContentKind = t.kind === 'word' || t.kind === 'cjk' || t.kind === 'other-letter';
      const atom = isContentKind && folded.length > 0;
      const symbolPlain = t.kind === 'symbol' && t.raw.replace(/[\p{Cf}\uFE0E\uFE0F]/gu, '').length > 0;
      const orphanMark = isContentKind && folded.length === 0;
      const invisJoiner = !atom && ((t.kind === 'symbol' && !symbolPlain) || orphanMark);
      const visConnPunct = t.kind === 'punct' && /^[-_'’‘`.\u02bc\u2032·・\uFF0D]$/u.test(t.raw.normalize('NFKC'));
      const isSlash = t.kind === 'punct' && t.raw.normalize('NFKC') === '/';
      const cueJoiner = !atom && (invisJoiner || visConnPunct);
      const hardBreak = t.kind === 'punct' && !visConnPunct;
      const invisible = cueJoiner && invisJoiner;
      const spaceBefore = idx > 0 && t.start > tokens[idx - 1].end;
      return { token: t, folded, atom, invisJoiner, visConnPunct, cueJoiner, invisible, hardBreak, isSlash, symbolPlain, spaceBefore };
    });
  }

  function refBudgetOk(sub) {
    let invRun = 0, allRun = 0, totalInv = 0;
    for (const m of sub) {
      if (m.invisible) totalInv++;
      if (m.atom || m.hardBreak) { invRun = 0; allRun = 0; }
      else if (m.cueJoiner) {
        allRun++;
        invRun = m.invisible ? invRun + 1 : 0;
        if (invRun > 4 || allRun > 8) return false;
      }
    }
    return totalInv <= 32;
  }

  function refPossessiveFree(sub) {
    const rawCompact = sub.map((m) => m.token.raw).join('');
    const rawSpaced = sub.map((m) => m.token.raw).join(' ');
    return !refPossessive(rawCompact) && !refPossessive(rawSpaced);
  }

  function refConnOk(sub) {
    const n = sub.length;
    for (let k = 0; k < n; k++) {
      const m = sub[k];
      if (m.hardBreak) return false;
      if (!m.visConnPunct) continue;
      let p = k - 1; while (p >= 0 && sub[p].invisJoiner) p--;
      let q = k + 1; while (q < n && sub[q].invisJoiner) q++;
      if (p < 0 || q >= n || !sub[p].atom || !sub[q].atom || m.spaceBefore) return false;
      const rawC = m.token.raw.normalize('NFKC');
      const prevNorm = sub[p].token.norm, nextNorm = sub[q].token.norm;
      if (rawC === '.') { if (!/[0-9]$/u.test(prevNorm) || !/^[0-9]/u.test(nextNorm)) return false; }
      else if (rawC === "'") { if (!/\p{L}$/u.test(prevNorm) || !/^\p{L}/u.test(nextNorm)) return false; }
      else if (!/[\p{L}\p{N}]$/u.test(prevNorm) || !/^[\p{L}\p{N}]/u.test(nextNorm)) return false;
    }
    return true;
  }

  function refJoinerTokenOk(g) {
    const n = g.length;
    for (let k = 0; k < n; k++) {
      if (!g[k].invisJoiner) continue;
      let a = k - 1; while (a >= 0 && g[a].invisJoiner) a--;
      let b = k + 1; while (b < n && g[b].invisJoiner) b++;
      if (a >= 0 && g[a].atom && refIsClosedSingle(g[a].folded)) {
        const la = Array.from(g[a].folded).length;
        if (la >= 2 || isOneLetterPron1(g[a].folded)) return false;
        if (b >= n || !g[b].atom || Array.from(g[b].folded).length < 2) return false;
        if (/^\p{Lu}/u.test(g[b].token.raw.normalize('NFKC'))) return false;
      }
      if (b < n && g[b].atom && refIsClosedSingle(g[b].folded)) return false;
    }
    return true;
  }

  function refBoundaryCutsOk(L, cuts) {
    if (L.length < 2 || cuts.length === 0) return true;
    const uniq = [...new Set(cuts)].filter((g) => g >= 1 && g <= L.length - 1).sort((a, b) => a - b);
    for (const g of uniq) {
      const sMin = Math.max(0, g - 15);
      for (let start = sMin; start < g; start++) {
        const eMin = Math.max(start + 2, g + 1);
        const eMax = Math.min(L.length, start + 16);
        for (let end = eMin; end <= eMax; end++) {
          if (refIsClosedAny(L.slice(start, end))) return false;
        }
      }
    }
    return true;
  }

  function refEdgePreSufOk(L, minLen) {
    const limit = Math.min(16, L.length - 1);
    for (let len = minLen; len <= limit; len++) {
      for (const e of [L.slice(0, len), L.slice(L.length - len)]) {
        if (e && !isEnDet(e) && refIsClosedSingle(e)) return false;
      }
    }
    return true;
  }

  function refLowerHeadCamelOk(segLists, noisy, hasCombiningMark) {
    if (noisy || hasCombiningMark || segLists.length !== 1) return false;
    const flat = segLists[0];
    if (flat.length < 2) return false;
    const h = flat[0];
    if (Array.from(h).length !== 1 || !isOneLetterPron1(refFold(h))) return false;
    for (const seg of flat.slice(1)) if (!isPascalSeg(seg)) return false;
    return true;
  }

  function refUpperCaseShapeOk(segLists, surface, lettersRaw, L, hasTechSuffix) {
    const hasLower = /\p{Ll}/u.test(lettersRaw);
    const isLongAllCaps = !hasLower && lettersRaw.length >= 4;
    const hasApostrophe = surface.includes("'");
    let strictPascal = true;
    for (let li = 0; li < segLists.length; li++) {
      const sgs = segLists[li];
      for (let si = 0; si < sgs.length; si++) {
        const seg = sgs[si];
        if (isPascalSeg(seg)) continue;
        strictPascal = false;
        if (!isSingleUpper(seg)) return false;
        const okInitial = hasApostrophe
          || (hasTechSuffix && segLists.length === 1 && li === 0 && si === 0)
          || (segLists.length === 1 && sgs.length === 2 && (si === 0 || si === 1));
        if (!okInitial) return false;
      }
    }
    if (!strictPascal && !refEdgePreSufOk(L, 2)) return false;
    if (isLongAllCaps && !refEdgePreSufOk(L, 3)) return false;
    return true;
  }

  function refFoldOrPartBlocked(f, isPart) {
    if (!f || !refIsClosedAny(f)) return false;
    if (isPart && refIsPronOnly(f)) return false;
    return Array.from(f).length >= 2 || isOneLetterPron1(f);
  }
  function refAtomPartsClean(raw) {
    const surf = raw.normalize('NFKC').replace(/[\p{Cf}\u00ad\uFEFF\p{M}\uFE0E\uFE0F]/gu, '');
    for (const ch of surf.split(SEG_CHUNK_RE).filter(Boolean)) {
      for (const part of segSplit(ch)) {
        const pf = refFold(part);
        if (pf && !/^\d+$/u.test(pf) && refFoldOrPartBlocked(pf, true)) return false;
      }
    }
    return true;
  }

  function refMixedCjkPrefixUpperOk(g, noisy, hasCombiningMark, surface, sForSeg) {
    if (noisy || hasCombiningMark || surface !== sForSeg) return false;
    const n = g.length;
    let k = 0;
    while (k < n && g[k].atom && g[k].token.kind === 'cjk') k++;
    if (k === 0 || k >= n) return false;
    for (let j = k; j < n; j++) {
      const m = g[j];
      if (!m.atom || m.token.kind !== 'word') return false;
    }
    const tailSurface = g.slice(k).map((m) => m.token.raw.normalize('NFKC')).join('');
    if (!/^\p{Script=Latin}[\p{Script=Latin}\p{Nd}]*$/u.test(tailSurface)) return false;
    if (!/\p{Lu}/u.test(tailSurface)) return false;
    return refGroupG(g.slice(k));
  }

  function refGroupG(g) {
    const n = g.length;
    if (n === 0 || !g.some((m) => m.atom)) return false;
    for (let k = 0; k < n; k++) {
      const m = g[k];
      if (m.hardBreak || m.isSlash || m.symbolPlain) return false;
      if (k > 0 && (m.spaceBefore || m.token.start !== g[k - 1].token.end)) return false;
    }
    if (!refBudgetOk(g) || !refPossessiveFree(g) || !refConnOk(g)) return false;
    for (const m of g) {
      if (m.atom && m.token.kind === 'cjk' && refIsClosedSingle(m.folded)) return false;
      if (m.atom && refFoldOrPartBlocked(m.folded, false)) return false;
      if (m.atom && !refAtomPartsClean(m.token.raw)) return false;
      if (m.atom && /[\uFE0E\uFE0F\u20E3]/u.test(m.token.raw)) return false;
    }
    if (!refJoinerTokenOk(g)) return false;
    let L = '', surface = '', noisy = false, hasCombiningMark = false;
    const cuts = [];
    for (const m of g) {
      if (m.atom) L += m.folded; else cuts.push(L.length);
      if (!m.invisJoiner) surface += m.token.raw.normalize('NFKC').replace(/[’‘\u02bc\u2032]/gu, "'");
      if (m.invisJoiner || m.visConnPunct || (m.atom && /\p{M}/u.test(m.token.raw))) noisy = true;
      if (m.atom && /\p{M}/u.test(m.token.raw)) hasCombiningMark = true;
    }
    surface = surface.replace(/\p{M}/gu, '');
    const sForSeg = surface.replace(/[+#]+$/u, '');
    if (!L || refIsClosedAny(L)) return false;
    if (/[+#]/u.test(sForSeg)) return false;
    const chunks = sForSeg.split(SEG_CHUNK_RE).filter(Boolean);
    for (const ch of chunks) {
      const cf = refFold(ch);
      if (cf && !/^\d+$/u.test(cf) && refIsClosedSingle(cf)) return false;
    }
    if (noisy && !refBoundaryCutsOk(L, cuts)) return false;
    const segLists = [];
    for (const ch of chunks) {
      const sgs = segSplit(ch);
      if (sgs.length) segLists.push(sgs);
    }
    for (const sgs of segLists) {
      for (const seg of sgs) {
        if (/^\d+$/u.test(seg)) continue;
        const sf = refFold(seg);
        if (sf && refIsClosedSingle(sf) && !refIsPronOnly(sf)) return false;
      }
    }
    const lettersRaw = surface.replace(/[^\p{L}]/gu, '');
    if (!/\p{Lu}/u.test(lettersRaw)) return true;
    if (/^\p{Ll}/u.test(lettersRaw)) return refLowerHeadCamelOk(segLists, noisy, hasCombiningMark);
    if (/^\p{Script=Han}/u.test(lettersRaw)) return refMixedCjkPrefixUpperOk(g, noisy, hasCombiningMark, surface, sForSeg);
    return refUpperCaseShapeOk(segLists, surface, lettersRaw, L, sForSeg.length !== surface.length);
  }

  function refPseudoCueFree(sub, groups, exempt) {
    const pTokens = [];
    for (let gi = 0; gi < groups.length; gi++) {
      if (exempt[gi]) continue;
      const [s, e] = groups[gi];
      const raw = sub.slice(s, e).filter((m) => m.atom).map((m) => m.token.raw).join('');
      if (raw) pTokens.push(raw);
    }
    if (pTokens.length <= 1) return true;
    const folds = pTokens.map((r) => refFold(r));
    for (let i = 0; i < folds.length; i++) {
      let acc = folds[i];
      for (let j = i + 1; j < Math.min(folds.length, i + 8); j++) {
        if (!folds[j]) break;
        acc += folds[j];
        if (acc.length > 16) break;
        if (allSet.has(acc) || refInf(acc) || refGer(acc)) return false;
      }
    }
    return true;
  }

  function refMetasAllowed(metas) {
    const sub = metas;
    const n = sub.length;
    if (n === 0) return false;
    if (!refBudgetOk(sub) || !refPossessiveFree(sub)) return false;
    const groups = [];
    for (let k = 0; k < n; k++) {
      if (k === 0 || sub[k].spaceBefore || sub[k].token.start !== sub[k - 1].token.end) groups.push([k, k + 1]);
      else groups[groups.length - 1][1] = k + 1;
    }
    const hasContentAtom = sub.some((m) => m.atom);
    const visible = sub.filter((m) => !m.invisJoiner);
    const hasSymbol = visible.some((m) => m.symbolPlain);
    if (!hasContentAtom) return visible.length > 0 && visible.every((m) => m.symbolPlain);
    if (hasSymbol) {
      return n === 3 && groups.length === 1
        && sub[0].symbolPlain && sub[1].visConnPunct && sub[1].token.raw.normalize('NFKC') === '-'
        && sub[2].token.kind === 'word' && /^[0-9]+$/u.test(sub[2].token.norm)
        && sub[0].token.end === sub[1].token.start && sub[1].token.end === sub[2].token.start;
    }
    if (sub.some((m) => m.isSlash)) {
      if (groups.length !== 1 || n < 3) return false;
      for (let k = 0; k < n; k++) {
        const m = sub[k];
        if (m.invisJoiner || m.atom) continue;
        if (!m.isSlash || k === 0 || k === n - 1 || !sub[k - 1].atom || !sub[k + 1].atom) return false;
      }
      let segStart = 0;
      const slashPos = sub.map((m, idx) => (m.isSlash ? idx : -1)).filter((idx) => idx >= 0);
      for (const endB of [...slashPos, n]) {
        let a = segStart, b = endB - 1;
        while (a < endB && sub[a].invisJoiner) a++;
        while (b >= segStart && sub[b].invisJoiner) b--;
        if (a > b || !refGroupG(sub.slice(a, b + 1))) return false;
        segStart = endB + 1;
      }
      return true;
    }
    if (!refConnOk(sub)) return false;
    if (groups.length === 1) return refGroupG(sub);
    const exempt = groups.map(() => false);
    const [s0, e0] = groups[0];
    if (e0 - s0 === 1 && sub[s0].atom && sub[s0].token.kind === 'word' && isLeadingDet(sub[s0].folded)) exempt[0] = true;
    for (let gi = 0; gi < groups.length - 1; gi++) {
      const [s, e] = groups[gi], [s2, e2] = groups[gi + 1];
      if (e - s !== 1 || e2 - s2 !== 1 || !sub[s].atom || !sub[s2].atom) continue;
      const rawA = sub[s].token.raw.normalize('NFKC'), rawB = sub[s2].token.raw.normalize('NFKC');
      if (isAllowedTo(sub[s].folded) && isAuxDo(sub[s2].folded) && /^\p{Lu}/u.test(rawA) && /^\p{Lu}/u.test(rawB)) {
        exempt[gi] = true; exempt[gi + 1] = true;
      }
    }
    for (let gi = 0; gi < groups.length; gi++) {
      if (exempt[gi]) continue;
      const [s, e] = groups[gi];
      if (gi > 0) {
        const groupRaw = sub.slice(s, e).map((m) => m.token.raw.normalize('NFKC')).join('');
        if (!/^\p{Lu}/u.test(groupRaw) && !/\p{Nd}/u.test(groupRaw)) return false;
      }
      if (!refGroupG(sub.slice(s, e))) return false;
    }
    return refPseudoCueFree(sub, groups, exempt);
  }

  function refValueGuardBlocked(v) {
    if (typeof v !== 'string' || v.length === 0 || v.trim().length === 0) return false;
    if (v.length > 8192) return true;
    const { tokens, capped } = tokenizeFn(v);
    if (capped || tokens.length === 0) return true;
    return !refMetasAllowed(refMetasOf(tokens));
  }

  function isVWordSingleDomain(v) {
    if (typeof v !== 'string' || v.length === 0 || v.trim().length === 0 || v.length > 8192) return false;
    const { tokens, capped } = tokenizeFn(v);
    if (capped || !tokens.length) return false;
    for (let i = 1; i < tokens.length; i++) if (tokens[i].start !== tokens[i - 1].end) return false;
    const metas = refMetasOf(tokens);
    return metas.some((m) => m.atom) && !metas.some((m) => m.symbolPlain || m.isSlash);
  }

  function refIsP2DbOpaqueAtomV3(v) {
    if (typeof v !== 'string' || v.length === 0 || v.length > 8192 || v.trim().length === 0) return false;
    const { tokens, capped } = tokenizeFn(v);
    if (capped || !tokens.length) return false;
    return refGroupG(refMetasOf(tokens));
  }

  return { refIsP2DbOpaqueAtomV3, refValueGuardBlocked, isVWordSingleDomain, refFold, refIsClosedSingle, refIsClosedAny, refGroupG, refMetasOf, refMetasAllowed };
}
