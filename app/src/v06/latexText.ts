// Lightweight inline LaTeX -> readable Unicode for OCR-produced translations.
//
// This is intentionally dependency-free and conservative: only math spans
// delimited by `\( ... \)` (or `\[ ... \]`) are rewritten. Everything outside
// those spans is returned verbatim (newlines and spacing included). Unknown
// commands are degraded by dropping the backslash/command shell, so a raw
// `\(`, `\)`, `\mathrm` or `^{` can never leak into the rendered translation.
//
// The converter also exposes a display <-> raw offset mapping. Translation
// marks are stored against the raw translation text, so selection offsets and
// rendered mark ranges must be translated through this mapping.

export type LatexDisplay = {
  /** Readable text. Its code-point count equals `ranges.length`. */
  text: string;
  /** Per display code point: the half-open [start, end) range of raw code points it stands for. */
  ranges: { start: number; end: number }[];
  /** Boundary maps: display code point index -> raw code point index for a selection start. */
  startMap: number[];
  /** Boundary maps: display code point index -> raw code point index for a selection end. */
  endMap: number[];
};

const SUP: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "−": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "/": "ᐟ", ".": "·",
  a: "ᵃ", b: "ᵇ", c: "ᶜ", d: "ᵈ", e: "ᵉ", f: "ᶠ", g: "ᵍ", h: "ʰ", i: "ⁱ", j: "ʲ", k: "ᵏ", l: "ˡ",
  m: "ᵐ", n: "ⁿ", o: "ᵒ", p: "ᵖ", r: "ʳ", s: "ˢ", t: "ᵗ", u: "ᵘ", v: "ᵛ", w: "ʷ", x: "ˣ", y: "ʸ", z: "ᶻ",
  A: "ᴬ", B: "ᴮ", D: "ᴰ", E: "ᴱ", G: "ᴳ", H: "ᴴ", I: "ᴵ", J: "ᴶ", K: "ᴷ", L: "ᴸ", M: "ᴹ", N: "ᴺ",
  O: "ᴼ", P: "ᴾ", R: "ᴿ", T: "ᵀ", U: "ᵁ", V: "ⱽ", W: "ᵂ",
};

const SUB: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "−": "₋", "=": "₌", "(": "₍", ")": "₎",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ", o: "ₒ", p: "ₚ",
  r: "ᵣ", s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ",
};

const GREEK: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η",
  theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", varkappa: "ϰ", lambda: "λ", mu: "μ", nu: "ν",
  xi: "ξ", omicron: "ο", pi: "π", varpi: "ϖ", rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς",
  tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ",
  Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};

const SYMBOLS: Record<string, string> = {
  pm: "±", mp: "∓", times: "×", div: "÷", cdot: "·", cdots: "⋯", ldots: "…", dots: "…",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", neq: "≠", ne: "≠", approx: "≈", sim: "∼", simeq: "≃",
  cong: "≅", equiv: "≡", propto: "∝", infty: "∞", partial: "∂", nabla: "∇", sum: "∑", prod: "∏",
  int: "∫", oint: "∮", to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔",
  Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", mapsto: "↦", uparrow: "↑", downarrow: "↓",
  in: "∈", notin: "∉", ni: "∋", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇",
  cup: "∪", cap: "∩", emptyset: "∅", varnothing: "∅", forall: "∀", exists: "∃", nexists: "∄",
  neg: "¬", lnot: "¬", land: "∧", wedge: "∧", lor: "∨", vee: "∨", perp: "⊥", parallel: "∥",
  angle: "∠", circ: "∘", bullet: "•", star: "⋆", ast: "∗", prime: "′", degree: "°",
  therefore: "∴", because: "∵", mid: "∣", setminus: "∖", backslash: "∖", langle: "⟨", rangle: "⟩",
  lvert: "|", rvert: "|", vert: "|", lVert: "‖", rVert: "‖", lceil: "⌈", rceil: "⌉", lfloor: "⌊",
  rfloor: "⌋", lt: "<", gt: ">", colon: ":", quad: " ", qquad: "  ", enspace: " ", thinspace: " ",
  hfill: " ", vfill: " ", noindent: "",
};

const ACCENTS: Record<string, string> = {
  hat: "\u0302", widehat: "\u0302", tilde: "\u0303", widetilde: "\u0303", bar: "\u0304",
  overline: "\u0305", vec: "\u20d7", dot: "\u0307", ddot: "\u0308", check: "\u030c",
  breve: "\u0306", acute: "\u0301", grave: "\u0300",
};

const UNWRAP = new Set([
  "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "mathcal", "mathscr", "mathbb", "mathnormal",
  "text", "textrm", "textit", "textbf", "textsf", "texttt", "textnormal", "emph", "operatorname",
  "mbox", "hbox", "ensuremath", "mathrm", "boldsymbol", "bm",
]);

const DELIMITER_COMMANDS = new Set([
  "left", "right", "middle", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr",
  "biggl", "biggr", "Biggl", "Biggr", "bigm", "Bigm",
]);

const DROP = new Set([
  "displaystyle", "textstyle", "scriptstyle", "scriptscriptstyle", "limits", "nolimits",
  "nonumber", "notag", "allowbreak", "relax", "mathstrut", "strut", "hphantom", "vphantom",
  "phantom", "ignorespaces", "protect", "nobreak", "linebreak", "newline",
]);

function toScript(text: string, table: Record<string, string>): string {
  let out = "";
  for (const ch of Array.from(text.replace(/\s+/g, ""))) out += table[ch] ?? ch;
  return out;
}

function convertMath(src: string): string {
  const cps = Array.from(src);
  let i = 0;

  function skipSpaces(): void {
    while (i < cps.length && /\s/.test(cps[i])) i += 1;
  }

  function readArg(): string {
    skipSpaces();
    if (i >= cps.length) return "";
    const ch = cps[i];
    if (ch === "{") {
      i += 1;
      return parseSeq(true);
    }
    if (ch === "\\") return parseCommand();
    i += 1;
    return ch;
  }

  function parseSeq(untilBrace: boolean): string {
    let out = "";
    while (i < cps.length) {
      const ch = cps[i];
      if (ch === "}") {
        i += 1;
        if (untilBrace) return out;
        continue;
      }
      if (ch === "{") {
        i += 1;
        out += parseSeq(true);
        continue;
      }
      if (ch === "\\") {
        out += parseCommand();
        continue;
      }
      if (ch === "^") {
        i += 1;
        out += toScript(readArg(), SUP);
        continue;
      }
      if (ch === "_") {
        i += 1;
        out += toScript(readArg(), SUB);
        continue;
      }
      if (ch === "&" || ch === "~") {
        i += 1;
        out += " ";
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  }

  function parseCommand(): string {
    i += 1; // backslash
    if (i >= cps.length) return "";
    const first = cps[i];
    if (!/[A-Za-z]/.test(first)) {
      i += 1;
      if (first === "\\") return " ";
      if (first === "," || first === ";" || first === ":" || first === " ") return " ";
      if (first === "!") return "";
      if ("{}%_&#$".includes(first)) return first;
      // A stray \( \) \[ \] (or any other escaped symbol) never survives.
      return "";
    }

    let name = "";
    while (i < cps.length && /[A-Za-z]/.test(cps[i])) {
      name += cps[i];
      i += 1;
    }
    if (cps[i] === "*") i += 1;

    const greek = GREEK[name];
    if (greek) return greek;
    const sym = SYMBOLS[name];
    if (sym !== undefined) return sym;
    const accent = ACCENTS[name];
    if (accent) {
      const inner = readArg();
      return inner ? inner + accent : "";
    }
    if (UNWRAP.has(name)) return readArg();
    if (name === "frac" || name === "dfrac" || name === "tfrac" || name === "cfrac") {
      const a = readArg();
      const b = readArg();
      return `${a}/${b}`;
    }
    if (name === "sqrt") {
      let index = "";
      if (cps[i] === "[") {
        i += 1;
        while (i < cps.length && cps[i] !== "]") {
          index += cps[i];
          i += 1;
        }
        if (cps[i] === "]") i += 1;
      }
      const arg = readArg();
      return `${index ? toScript(index, SUP) : ""}√${Array.from(arg).length <= 1 ? arg : `(${arg})`}`;
    }
    if (name === "binom" || name === "dbinom" || name === "tbinom") {
      const n = readArg();
      const k = readArg();
      return `C(${n}, ${k})`;
    }
    if (name === "overset" || name === "underset" || name === "stackrel") {
      readArg();
      return readArg();
    }
    if (name === "textcolor" || name === "colorbox") {
      readArg();
      return readArg();
    }
    if (name === "color" || name === "hspace" || name === "vspace" || name === "label" || name === "tag" || name === "begin" || name === "end") {
      readArg();
      return "";
    }
    if (DELIMITER_COMMANDS.has(name)) {
      const delimiter = readArg();
      return delimiter === "." ? "" : delimiter;
    }
    if (DROP.has(name)) return "";

    // Unknown command: drop the backslash shell. If it was invoked like a
    // wrapper (`\foo{...}`) keep the readable argument, otherwise keep the
    // bare word minus its backslash.
    skipSpaces();
    if (cps[i] === "{") return readArg();
    return name;
  }

  return parseSeq(false);
}

/** Convert inline math inside a plain-text translation into readable Unicode. */
export function inlineLatexToReadable(input: string): string {
  return inlineLatexToDisplay(input).text;
}

/**
 * Convert inline math and expose raw <-> display code point mappings.
 * Only `\( ... \)` / `\[ ... \]` spans are rewritten; everything else is kept.
 */
export function inlineLatexToDisplay(input: string): LatexDisplay {
  const cps = Array.from(input);
  const units: { ch: string; start: number; end: number }[] = [];
  let i = 0;

  while (i < cps.length) {
    if (cps[i] === "\\" && (cps[i + 1] === "(" || cps[i + 1] === "[")) {
      const close = cps[i + 1] === "(" ? ")" : "]";
      let j = i + 2;
      while (j < cps.length - 1 && !(cps[j] === "\\" && cps[j + 1] === close)) j += 1;
      const hasClose = j < cps.length - 1;
      const contentEnd = hasClose ? j : cps.length;
      const rawStart = i;
      const rawEnd = hasClose ? j + 2 : cps.length;
      const converted = convertMath(cps.slice(i + 2, contentEnd).join(""))
        .replace(/\s+/g, " ")
        .trim();
      for (const ch of Array.from(converted)) units.push({ ch, start: rawStart, end: rawEnd });
      i = rawEnd;
      continue;
    }
    units.push({ ch: cps[i], start: i, end: i + 1 });
    i += 1;
  }

  const ranges = units.map((unit) => ({ start: unit.start, end: unit.end }));
  const text = units.map((unit) => unit.ch).join("");
  const count = units.length;
  const startMap = new Array<number>(count + 1).fill(0);
  const endMap = new Array<number>(count + 1).fill(0);
  if (count === 0) return { text, ranges, startMap, endMap };

  startMap[0] = units[0].start;
  endMap[0] = units[0].start;
  for (let boundary = 1; boundary < count; boundary += 1) {
    const prev = units[boundary - 1];
    const next = units[boundary];
    const sameGroup = prev.start === next.start && prev.end === next.end;
    if (sameGroup) {
      // A boundary inside one rewritten math span selects that span as a whole.
      startMap[boundary] = prev.start;
      endMap[boundary] = prev.end;
    } else if (prev.end === next.start) {
      startMap[boundary] = prev.end;
      endMap[boundary] = prev.end;
    } else {
      startMap[boundary] = next.start;
      endMap[boundary] = prev.end;
    }
  }
  startMap[count] = units[count - 1].end;
  endMap[count] = units[count - 1].end;
  return { text, ranges, startMap, endMap };
}
