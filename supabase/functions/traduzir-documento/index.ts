// redeploy 2026-12-18 verify_jwt=true
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { unzipSync, zipSync } from "npm:fflate@0.8.2";
import Anthropic from "npm:@anthropic-ai/sdk@1.22.0";

// Traducao de documentos DOCX/PPTX preservando layout.
//
// DOCX e PPTX sao pacotes ZIP contendo XML: o texto vive em nos <w:t> (Word)
// e <a:t> (PowerPoint), separados da formatacao. A estrategia e substituir
// apenas o conteudo desses nos, paragrafo a paragrafo, mantendo todo o resto
// do pacote intacto (imagens, estilos, posicionamento).
//
// PDF nao e suportado: e um formato de layout fixo (texto posicionado por
// coordenadas, fontes embutidas por subconjunto de glifos) — nao ha como
// reinserir texto traduzido preservando o layout com fidelidade.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Client-Info, Apikey",
};

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
// Opcional: troca o modelo sem mexer no codigo.
const CLAUDE_MODEL = Deno.env.get("CLAUDE_MODEL") || "claude-opus-5-5";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const MAX_SEGMENTOS = 600;
// Lotes pequenos: quanto menor a lista, mais facil a traducao voltar com a
// mesma quantidade de trechos que foi enviada.
const BATCH_MAX_ITENS = 15;
const BATCH_MAX_CHARS = 3500;
// Quem chama espera a resposta na tela, entao os lotes andam em paralelo.
const LOTES_EM_PARALELO = 4;
const TIMEOUT_CLAUDE_MS = 120_000;

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface FormatoDoc {
  arquivos: RegExp;
  paragrafo: RegExp;
  texto: RegExp;
  novoTexto: (t: string) => string;
}

const FORMATOS: Record<string, FormatoDoc> = {
  docx: {
    arquivos: /^word\/(document|header\d*|footer\d*)\.xml$/,
    paragrafo: /<w:p[ >][\s\S]*?<\/w:p>/g,
    texto: /<w:t(?:\s[^>]*)?\/>|<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g,
    novoTexto: (t) => `<w:t xml:space="preserve">${xmlEscape(t)}</w:t>`,
  },
  pptx: {
    arquivos: /^ppt\/slides\/slide\d+\.xml$/,
    paragrafo: /<a:p>[\s\S]*?<\/a:p>/g,
    texto: /<a:t\/>|<a:t>[\s\S]*?<\/a:t>/g,
    novoTexto: (t) => `<a:t>${xmlEscape(t)}</a:t>`,
  },
};

function textoDoParagrafo(paragrafoXml: string, fmt: FormatoDoc): string {
  const partes: string[] = [];
  for (const m of paragrafoXml.match(fmt.texto) ?? []) {
    const inner = m.match(/>([\s\S]*)</);
    partes.push(inner ? xmlUnescape(inner[1]) : "");
  }
  return partes.join("");
}

function injetarTexto(paragrafoXml: string, fmt: FormatoDoc, traduzido: string): string {
  let primeiro = true;
  return paragrafoXml.replace(fmt.texto, () => {
    if (primeiro) {
      primeiro = false;
      return fmt.novoTexto(traduzido);
    }
    return fmt.novoTexto("");
  });
}

const claude = new Anthropic({ apiKey: ANTHROPIC_API_KEY || "ausente" });

const SISTEMA = `Você é um tradutor profissional de português para inglês e espanhol, especializado na comunicação institucional do Clube de Regatas do Flamengo. Você recebe trechos soltos de um documento do clube (apresentação ou relatório) e devolve cada um traduzido, para ser recolocado no mesmo lugar do layout.

- Devolva exatamente um item para cada trecho recebido, na mesma ordem. Não junte, não divida e não pule trechos. Trecho vazio ou sem tradução volta como está.
- Preserve nomes próprios, siglas, números, datas e valores.
- Não acrescente nem retire informação. Mantenha o tamanho parecido com o do original, porque o texto volta para uma caixa de tamanho fixo.
- Nome de clube nunca se traduz. Clube brasileiro fica como está em português ("União Corinthians", "Atlético-MG").
- Apelidos do clube não se traduzem: "Rubro-Negro" e "Mengão" ficam assim nas duas línguas.
- Em espanhol, use o registro rioplatense de imprensa.`;

const ESQUEMA = {
  type: "object",
  properties: { traducoes: { type: "array", items: { type: "string" } } },
  required: ["traducoes"],
  additionalProperties: false,
};

async function chamarClaude(pedido: string): Promise<string[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_CLAUDE_MS);
  let resposta: Anthropic.Beta.BetaMessage;
  try {
    // "fallbacks" repete o pedido em outro modelo, na mesma chamada, se o
    // filtro de seguranca recusar um trecho por engano.
    resposta = await claude.beta.messages
      .stream(
        {
          model: CLAUDE_MODEL,
          max_tokens: 32000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: SISTEMA,
          output_config: {
            effort: "low",
            format: { type: "json_schema", schema: ESQUEMA },
          },
          messages: [{ role: "user", content: pedido }],
        },
        { signal: ctrl.signal }
      )
      .finalMessage();
  } catch (e: any) {
    if (e instanceof Anthropic.APIUserAbortError) {
      throw new Error(
        `Claude nao respondeu em ${Math.round(TIMEOUT_CLAUDE_MS / 1000)}s. Tente de novo.`
      );
    }
    if (e instanceof Anthropic.AuthenticationError) {
      throw new Error(
        "Claude 401: a chave ANTHROPIC_API_KEY foi recusada. Confira se ela " +
          "ainda esta ativa em platform.claude.com."
      );
    }
    if (e instanceof Anthropic.APIError) {
      // Sem status quando a conexao cai, ou quando o erro chega no meio da
      // resposta.
      const detalhe = (e.error as any)?.error?.message ?? e.message;
      throw new Error(
        `Claude ${e.status ?? "interrompido"}: ${String(detalhe).slice(0, 300)}`
      );
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }

  if (resposta.stop_reason === "refusal") {
    throw new Error("O Claude recusou um trecho pelo filtro de seguranca.");
  }
  // Resposta cortada nao da para aproveitar: volta vazia e o lote e dividido.
  if (resposta.stop_reason === "max_tokens") return [];
  const saida = resposta.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("");
  try {
    return JSON.parse(saida).traducoes;
  } catch {
    throw new Error(
      `Resposta do Claude fora do formato. Preview: "${saida.slice(0, 200)}"`
    );
  }
}

function montarPrompt(textos: string[], idioma: "en" | "es", refs: string[]): string {
  const alvo = idioma === "en" ? "inglês" : "espanhol";
  return [
    `Traduza para ${alvo} os ${textos.length} trechos abaixo.`,
    refs.length
      ? `Veículos de referência para o tom e o vocabulário no idioma de destino:\n${refs.join("\n")}`
      : "",
    `Trechos (JSON):\n${JSON.stringify(textos)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// Se a traducao voltar com uma quantidade de trechos diferente da enviada, nao
// da para saber qual e de qual: divide o lote ao meio e repete.
async function traduzirComFallback(
  textos: string[],
  idioma: "en" | "es",
  refs: string[]
): Promise<string[]> {
  const traduzidos = await chamarClaude(montarPrompt(textos, idioma, refs));
  if (traduzidos.length === textos.length) return traduzidos;

  if (textos.length === 1) {
    throw new Error(
      `O Claude nao devolveu a traducao de um trecho: "${textos[0].slice(0, 200)}"`
    );
  }

  const meio = Math.ceil(textos.length / 2);
  const a = await traduzirComFallback(textos.slice(0, meio), idioma, refs);
  const b = await traduzirComFallback(textos.slice(meio), idioma, refs);
  return [...a, ...b];
}

function base64ParaBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesParaBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    if (!ANTHROPIC_API_KEY) {
      throw new Error(
        "Secret obrigatorio ausente: ANTHROPIC_API_KEY. Crie a chave em " +
          "platform.claude.com e cadastre nos secrets das edge functions."
      );
    }

    const body = await req.json();
    const { filename, fileBase64, idioma } = body as {
      filename?: string;
      fileBase64?: string;
      idioma?: string;
    };

    if (!filename || !fileBase64 || (idioma !== "en" && idioma !== "es")) {
      return respond(
        { error: "Envie filename, fileBase64 e idioma ('en' ou 'es')." },
        400
      );
    }

    const ext = filename.toLowerCase().split(".").pop() ?? "";
    if (ext === "pdf") {
      return respond(
        {
          error:
            "PDF nao e suportado para traducao com layout preservado: e um formato de layout fixo. Envie o PPTX ou DOCX original que gerou o PDF.",
        },
        400
      );
    }
    const fmt = FORMATOS[ext];
    if (!fmt) {
      return respond({ error: `Formato .${ext} nao suportado. Use .docx ou .pptx.` }, 400);
    }

    const zip = unzipSync(base64ParaBytes(fileBase64));
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    // 1) Extrai os paragrafos com texto de todos os XMLs relevantes
    const segmentos: { arquivo: string; indice: number; texto: string }[] = [];
    const xmls: Record<string, string> = {};
    for (const nome of Object.keys(zip)) {
      if (!fmt.arquivos.test(nome)) continue;
      const xml = decoder.decode(zip[nome]);
      xmls[nome] = xml;
      let indice = 0;
      for (const p of xml.match(fmt.paragrafo) ?? []) {
        const texto = textoDoParagrafo(p, fmt);
        if (/\p{L}/u.test(texto)) {
          segmentos.push({ arquivo: nome, indice, texto });
        }
        indice++;
      }
    }

    if (segmentos.length === 0) {
      return respond({ error: "Nenhum texto encontrado no documento." }, 400);
    }
    if (segmentos.length > MAX_SEGMENTOS) {
      return respond(
        {
          error: `Documento muito grande (${segmentos.length} trechos; limite ${MAX_SEGMENTOS}). Divida o arquivo.`,
        },
        400
      );
    }

    // 2) Referencias ativas do idioma de destino (mesma base das noticias)
    const { data: refsData } = await supabase
      .from("referencias_traducao")
      .select("url")
      .eq("ativo", true)
      .eq("idioma", idioma);
    const refs = (refsData ?? []).map((r) => r.url);

    // 3) Traduz em lotes
    const traducoes = new Map<string, string>();
    let lote: typeof segmentos = [];
    let chars = 0;
    const lotes: (typeof segmentos)[] = [];
    for (const seg of segmentos) {
      if (lote.length >= BATCH_MAX_ITENS || chars + seg.texto.length > BATCH_MAX_CHARS) {
        if (lote.length) lotes.push(lote);
        lote = [];
        chars = 0;
      }
      lote.push(seg);
      chars += seg.texto.length;
    }
    if (lote.length) lotes.push(lote);

    for (let i = 0; i < lotes.length; i += LOTES_EM_PARALELO) {
      await Promise.all(
        lotes.slice(i, i + LOTES_EM_PARALELO).map(async (l) => {
          const resultado = await traduzirComFallback(l.map((s) => s.texto), idioma, refs);
          l.forEach((s, j) => traducoes.set(`${s.arquivo}#${s.indice}`, resultado[j]));
        })
      );
    }

    // 4) Reinjeta as traducoes nos XMLs, paragrafo a paragrafo
    for (const nome of Object.keys(xmls)) {
      let indice = 0;
      xmls[nome] = xmls[nome].replace(fmt.paragrafo, (p) => {
        const traduzido = traducoes.get(`${nome}#${indice}`);
        indice++;
        return traduzido !== undefined ? injetarTexto(p, fmt, traduzido) : p;
      });
      zip[nome] = encoder.encode(xmls[nome]);
    }

    // 5) Reempacota o documento
    const saida = zipSync(zip, { level: 6 });
    const base = filename.replace(/\.[^.]+$/, "");
    return respond({
      ok: true,
      filename: `${base}_${idioma}.${ext}`,
      fileBase64: bytesParaBase64(saida),
      segmentos: segmentos.length,
    });
  } catch (e: any) {
    return respond({ error: String(e?.message ?? e) }, 500);
  }
});
