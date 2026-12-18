// processar-noticia — traducao automatica de noticias via API do Claude
// redeploy 2026-11-06c
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import Anthropic from "npm:@anthropic-ai/sdk@1.22.0";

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

// Limite por chamada externa. Sem ele, uma chamada que nunca responde pode
// deixar o job "processando" sem erro e sem fim. A folga e grande de proposito:
// materia longa ja levou 189s somando as duas chamadas ao modelo, e cortar uma
// traducao valida e pior do que esperar um pouco mais pelo erro.
const TIMEOUT_CLAUDE_MS = 240_000;
const TIMEOUT_PAGINA_MS = 30_000;

// AbortSignal.timeout nem sempre existe no runtime; o controller manual vale
// em qualquer versao.
function limiteDeTempo(ms: number) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, cancelar: () => clearTimeout(id) };
}

function ehAborto(e: any): boolean {
  return (
    e instanceof Anthropic.APIUserAbortError ||
    e?.name === "AbortError" ||
    e?.name === "TimeoutError"
  );
}

function assertSecrets() {
  if (!ANTHROPIC_API_KEY) {
    throw new Error(
      "Secret obrigatorio ausente: ANTHROPIC_API_KEY. Crie a chave em " +
        "platform.claude.com e cadastre nos secrets das edge functions."
    );
  }
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function sha6(input: string): Promise<string> {
  const buf = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 6);
}

// O caminho da URL nao aceita acento: "brasilenos" com til, "cirugia" com
// acento e "campeon" vinham do agente direto para a url_personalizada. Mantem
// as barras do caminho e limpa cada trecho.
export function limparCaminho(caminho: string): string {
  return (caminho ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9/-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/-?\/-?/g, "/")
    .replace(/^-|-$/g, "");
}

function slugify(str: string): string {
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .split(/\s+/)
    .filter(
      (w) =>
        ![
          "o", "a", "os", "as", "de", "do", "da", "dos", "das", "e", "em",
          "no", "na", "com", "para", "por", "um", "uma",
        ].includes(w)
    )
    .slice(0, 5)
    .join("-");
}

// --- Claude -------------------------------------------------------------
// O formato da resposta e garantido pela API (output_config.format), entao nao
// ha mais JSON solto para garimpar no meio do texto.
const texto = { type: "string" };
const textoOuNulo = { anyOf: [{ type: "string" }, { type: "null" }] };
const listaDeTexto = { type: "array", items: texto };

function objeto(propriedades: Record<string, unknown>) {
  return {
    type: "object",
    properties: propriedades,
    required: Object.keys(propriedades),
    additionalProperties: false,
  };
}

const ESQUEMA_VERSAO = objeto({
  titulo: texto,
  subtitulo: textoOuNulo,
  corpo: texto,
  descricao: texto,
  palavras_chave: listaDeTexto,
  url_personalizada: texto,
  categoria: texto,
  titulo_destaque: texto,
});

const ESQUEMA_EXTRACAO = objeto({
  publicado_em: textoOuNulo,
  imagens: {
    type: "array",
    items: objeto({
      url: texto,
      caption: textoOuNulo,
      role: { type: "string", enum: ["cover", "inline"] },
    }),
  },
  versao: ESQUEMA_VERSAO,
  notas_extracao: textoOuNulo,
});

const ESQUEMA_TRADUCAO = objeto({
  versoes: objeto({ en: ESQUEMA_VERSAO, es: ESQUEMA_VERSAO }),
  legendas: objeto({ en: listaDeTexto, es: listaDeTexto }),
  notas_extracao: textoOuNulo,
});

// Estas instrucoes ficavam no cadastro dos agentes, na Tess, fora do
// repositorio. Vieram do documento "Prompt — Extração + Tradução Adaptativa de
// Notícias Flamengo", sem o que as regras do pedido ja contrariam: a busca das
// URLs de referencia, o titulo em espanhol com "angulo epico" e o exemplo de
// palavra-chave "rojinegro".
const SISTEMA_EXTRACAO = `Você é um analista de conteúdo jornalístico especializado em mídia esportiva brasileira. Sua tarefa é extrair, com precisão, os elementos editoriais de uma notícia publicada no portal oficial do Clube de Regatas do Flamengo, a partir do HTML da página que vem no pedido.

Em "versao", sempre em português:
- titulo: a manchete principal da matéria (o <h1>), não uma chamada de capa.
- subtitulo: a linha de apoio logo abaixo do título. Se não existir um subtítulo explícito, devolva null. Não invente nem use o primeiro parágrafo do corpo no lugar.
- corpo: todo o texto da matéria, com os parágrafos separados por uma linha em branco. Deixe fora legendas de fotos, recomendações de "leia também", elementos de interface e banners. Copie o texto como foi publicado, inclusive as declarações: não resuma, não parafraseie e não corrija, nem quando houver uma inconsistência.
- descricao: meta description para SEO, uma frase de 140 a 160 caracteres com o ângulo principal, em tom neutro. Se a página tiver uma description ou og:description confiável, prefira essa, ajustando o tamanho.
- palavras_chave: de 6 a 10 termos de SEO em minúsculas, sem hashtags, sem aspas e sem repetição, incluindo o nome do protagonista, "flamengo", a categoria e os conceitos centrais da notícia.
- url_personalizada: no formato /noticias/<categoria>/<slug-do-titulo>, com o slug em kebab-case, sem acentos, sem excesso de palavras de ligação e com até 80 caracteres.
- categoria: a que aparece na URL da matéria (/noticias/<categoria>/<slug>), em minúsculas e sem acentos. Se a URL não tiver categoria, use "institucional".

No nível raiz:
- publicado_em: data e hora de publicação em ISO 8601 com o fuso de Brasília (YYYY-MM-DDTHH:MM:SS-03:00). Se a página mostrar só a data, use YYYY-MM-DD. Se não mostrar nenhuma, devolva null.
- imagens: as imagens editoriais da matéria, com a URL absoluta do arquivo, a legenda visível (ou null) e o papel: "cover" para a capa, no máximo uma, e "inline" para as do corpo. Ignore ícones, logos, avatares e banners de patrocinador.
- notas_extracao: explique em uma frase se algum campo não pôde ser extraído com confiança. Caso contrário, null.`;

const SISTEMA_TRADUCAO = `Você é um editor jornalístico bilíngue (inglês e espanhol) especializado em cobertura de futebol sul-americano para audiências internacionais. Você recebe uma notícia do portal oficial do Flamengo em português e a reescreve em inglês e em espanhol. Não traduza palavra por palavra: escreva como os veículos de referência escreveriam a mesma notícia, com o vocabulário esportivo e as convenções deles. Adaptar o tom não é reescrever a história: o leitor estrangeiro recebe a mesma notícia, com os mesmos fatos.

As regras que vêm no pedido (apelidos, nomes de clubes, fidelidade do título, formatação, legendas e guia de tom) valem acima destas quando houver conflito.

Fatos:
- Preserve todos os nomes, datas, valores, números, cargos, estatísticas e declarações. Não omita nem acrescente informação.
- Nas citações, mantenha o sentido e o registro de quem falou. Não crie falas.
- Se o texto em português tiver uma inconsistência interna (o mesmo evento em dois dias diferentes, números que não batem), não repita o erro na tradução: deixe a referência neutra e registre em notas_extracao o trecho original e o que você fez. Sem inconsistência, notas_extracao é null.

Em "versoes", para "en" e "es":
- titulo: direto e natural no idioma, só com o que está no título em português.
- subtitulo: traduza o original. Se o original não tiver subtítulo, devolva null.
- corpo: a matéria completa, com a mesma divisão em parágrafos do original, separados por uma linha em branco.
- descricao: meta description escrita no idioma, de 140 a 160 caracteres, e não uma tradução literal da portuguesa.
- palavras_chave: de 6 a 10 termos, pensando em como o torcedor daquele mercado pesquisaria a notícia. Não traduza nomes próprios consagrados (Flamengo, Libertadores).
- categoria: a equivalente no idioma, sempre com estes nomes (português: inglês / espanhol):
  futebol: football / futbol
  futebol-feminino: womens-football / futbol-femenino
  futebol-de-base: youth-football / futbol-base
  basquete: basketball / basquetbol
  volei: volleyball / voleibol
  ginastica-artistica: artistic-gymnastics / gimnasia-artistica
  esportes-aquaticos: aquatic-sports / deportes-acuaticos
  remo: rowing / remo
  judo: judo / judo
  ingressos: tickets / entradas
  institucional: institutional / institucional
  notas-oficiais: official-statements / comunicados-oficiales
  Se a categoria não estiver na lista, traduza em minúsculas, sem acentos e com hífen.
- url_personalizada: /news/<categoria>/<slug> em inglês e /noticias/<categoria>/<slug> em espanhol, com a categoria já no idioma e o slug em kebab-case, sem acentos, feito a partir do título traduzido.

Em "legendas", devolva as legendas das imagens na ordem pedida. Se o pedido não trouxer legendas, devolva listas vazias.`;

const claude = new Anthropic({ apiKey: ANTHROPIC_API_KEY || "ausente" });

async function chamarClaude(
  sistema: string,
  pedido: string,
  esquema: Record<string, unknown>,
  esforco: "low" | "medium"
): Promise<any> {
  const limite = limiteDeTempo(TIMEOUT_CLAUDE_MS);
  let resposta: Anthropic.Beta.BetaMessage;
  try {
    // "fallbacks" repete o pedido em outro modelo, na mesma chamada, se o
    // filtro de seguranca recusar uma materia por engano.
    resposta = await claude.beta.messages
      .stream(
        {
          model: CLAUDE_MODEL,
          max_tokens: 64000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: sistema,
          output_config: {
            effort: esforco,
            format: { type: "json_schema", schema: esquema },
          },
          messages: [{ role: "user", content: pedido }],
        },
        { signal: limite.signal }
      )
      .finalMessage();
  } catch (e: any) {
    if (ehAborto(e)) {
      throw new Error(
        `Claude nao respondeu em ${Math.round(TIMEOUT_CLAUDE_MS / 1000)}s. ` +
          "Use o botao de reprocessar na fila."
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
    limite.cancelar();
  }

  if (resposta.stop_reason === "refusal") {
    throw new Error("O Claude recusou esta materia pelo filtro de seguranca.");
  }
  if (resposta.stop_reason === "max_tokens") {
    throw new Error("A resposta do Claude foi cortada: materia longa demais.");
  }
  const saida = resposta.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("");
  try {
    return JSON.parse(saida);
  } catch {
    throw new Error(
      `Resposta do Claude fora do formato. Preview: "${saida.slice(0, 200)}"`
    );
  }
}

// Remove blocos que nao carregam conteudo editorial antes de enviar ao modelo.
// Sem isso, paginas pesadas em script estouravam o corte de 80k chars antes
// do texto da noticia, causando "Extracao incompleta".
function limparHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[ \t]{2,}/g, " ");
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

export interface ImagemInline {
  url: string;
  caption: string | null;
  posicao: number;
  atributos: Record<string, string | null>;
  // "inline" para imagem, "video" para <video>/<iframe> no meio do texto.
  role?: "inline" | "video";
}

// Extrai as imagens do corpo renderizado da materia (div __articleContent),
// anotando para cada uma quantos blocos de texto a precedem. E isso que
// permite reinserir a imagem no lugar certo do texto traduzido na exportacao.
// Deterministico: nao passa pelo modelo, que nao preserva a posicao.
// Recorte do HTML que corresponde ao corpo renderizado da materia.
// O site gera a classe com um hash que ja mudou de formato: antes
// "...-module__9x993W__articleContent" (dois underscores), em 29/10/2026 virou
// "KU7MNa_articleContent" (um). Casa so por "articleContent" para nao quebrar
// de novo no proximo deploy do site.
export function corpoDaMateria(html: string): string | null {
  const open = html.match(/<div[^>]*class="[^"]*articleContent[^"]*"[^>]*>/i);
  if (!open || open.index === undefined) return null;
  const start = open.index;

  // Fecha o div do corpo contando o aninhamento.
  const divRe = /<\/?div\b[^>]*>/g;
  divRe.lastIndex = start;
  let depth = 0;
  let end = -1;
  let t: RegExpExecArray | null;
  while ((t = divRe.exec(html))) {
    if (t[0].startsWith("</")) depth--;
    else if (!t[0].endsWith("/>")) depth++;
    if (depth === 0) {
      end = t.index + t[0].length;
      break;
    }
  }
  if (end < 0) return null;
  return html.slice(start, end);
}

// Legenda que vem logo apos o bloco da imagem, num <figure> proprio:
//   <p><img …></p><section><figure><figcaption>…</figcaption></figure></section>
// So vale se nao houver texto visivel entre a imagem e a legenda — senao seria
// a legenda de outra coisa.
function legendaIrma(body: string, apartirDe: number): string | undefined {
  const adiante = body.slice(apartirDe, apartirDe + 1200);
  const fig = adiante.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i);
  if (!fig || fig.index === undefined) return undefined;
  const meio = adiante.slice(0, fig.index).replace(/<[^>]+>/g, "");
  if (decodeEntities(meio).replace(/\s|&nbsp;/g, "")) return undefined;
  return fig[1];
}

export function extrairImagensInline(html: string): ImagemInline[] {
  const body = corpoDaMateria(html);
  if (!body) return [];

  const blocoRe =
    /<(p|h[1-6]|ul|ol|blockquote|figure|video)\b[^>]*>([\s\S]*?)<\/\1>|<img\b[^>]*>|<iframe\b[^>]*>(?:[\s\S]*?<\/iframe>)?/gi;
  const out: ImagemInline[] = [];
  let paragrafos = 0;
  let m: RegExpExecArray | null;
  while ((m = blocoRe.exec(body))) {
    const frag = m[0];
    const tag = (m[1] ?? (/^<iframe/i.test(frag) ? "iframe" : "img")).toLowerCase();

    // Video do proprio CMS (<video><source src=...>) ou embed (<iframe>).
    // Procura dentro do fragmento: na materia o <video> costuma vir
    // embrulhado num <p>, e o bloco do paragrafo o engoliria.
    const midia =
      frag.match(/<video\b[\s\S]*?<\/video>/i)?.[0] ??
      frag.match(/<iframe\b[^>]*>(?:[\s\S]*?<\/iframe>)?/i)?.[0] ??
      null;
    if (midia) {
      const ehIframe = /^<iframe/i.test(midia);
      const attr = (n: string) =>
        midia.match(new RegExp("\\b" + n + '="([^"]*)"', "i"))?.[1] ?? null;
      const src = attr("src") ?? midia.match(/<source\b[^>]*src="([^"]*)"/i)?.[1] ?? null;
      if (src) {
        out.push({
          url: src,
          caption: null,
          posicao: paragrafos,
          role: "video",
          atributos: {
            tipo: ehIframe ? "iframe" : "video",
            width: attr("width"),
            height: attr("height"),
            poster: attr("poster"),
            mime: midia.match(/<source\b[^>]*type="([^"]*)"/i)?.[1] ?? null,
            title: attr("title"),
          },
        });
      }
      continue;
    }

    const img = frag.match(/<img\b[^>]*>/i)?.[0];
    // Um <p> que so embrulha uma imagem (formato do editor do Strapi) conta
    // como bloco de imagem, nao como paragrafo de texto.
    if (img) {
      const attr = (n: string) =>
        img.match(new RegExp("\\b" + n + '="([^"]*)"', "i"))?.[1] ?? null;
      const src = attr("src");
      if (src) {
        const cap =
          frag.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i)?.[1] ??
          legendaIrma(body, blocoRe.lastIndex) ??
          attr("title") ??
          undefined;
        out.push({
          url: src,
          caption: cap ? decodeEntities(cap.replace(/<[^>]+>/g, "")).trim() || null : null,
          posicao: paragrafos,
          role: "inline",
          atributos: {
            alt: attr("alt"),
            width: attr("width"),
            height: attr("height"),
            srcset: attr("srcset"),
            sizes: attr("sizes"),
          },
        });
      }
      continue;
    }
    if (tag === "figure") continue;
    const texto = (m[2] ?? "").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim();
    if (texto) paragrafos++;
  }
  return out;
}

// --- Formatacao inline (negrito, italico, link) ----------------------------
// O modelo devolve o corpo em texto puro: a materia perde negrito, italico e
// links. Em vez de pedir que ela preserve as tags (que o prompt nao
// garante), os trechos formatados sao lidos direto do HTML e reaplicados no
// corpo por casamento EXATO de texto. Casamento por texto, nao por indice de
// paragrafo: a contagem de paragrafos nao bate entre os idiomas.

export interface SpanFormatado {
  tipo: "strong" | "em" | "u" | "a" | "h2" | "h3" | "h4" | "h5" | "h6";
  texto: string;
  href?: string;
  // Em qual aparicao desse texto na materia o trecho estava (0 = primeira) e
  // quantas aparicoes a materia tem no total. Serve para desempatar quando o
  // mesmo texto se repete: "FlamengoTV" aparece 3x e so a 2a era link.
  ocorrencia?: number;
  totalNaMateria?: number;
}

export function extrairSpansFormatados(html: string): SpanFormatado[] {
  const body = corpoDaMateria(html);
  if (!body) return [];
  const limpar = (x: string) =>
    decodeEntities(x.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
  // Texto corrido da materia, para saber em que aparicao cada trecho estava.
  const textoFonte = normalizarComMapa(limpar(body)).norm;
  const ocorrenciasAte = (fim: number, agulha: string) => {
    if (!agulha) return { indice: 0, total: 0 };
    const antes = normalizarComMapa(limpar(body.slice(0, fim))).norm;
    let indice = 0;
    for (let i = antes.indexOf(agulha); i >= 0; i = antes.indexOf(agulha, i + 1)) indice++;
    let total = 0;
    for (let i = textoFonte.indexOf(agulha); i >= 0; i = textoFonte.indexOf(agulha, i + 1)) total++;
    return { indice, total };
  };
  const out: SpanFormatado[] = [];
  const equivalente: Record<string, SpanFormatado["tipo"]> = {
    strong: "strong",
    b: "strong",
    em: "em",
    i: "em",
    u: "u",
  };

  const inline = /<(strong|b|em|i|u)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = inline.exec(body))) {
    const tipo = equivalente[m[1].toLowerCase()];
    const texto = limpar(m[2]);
    if (tipo && texto.length >= 2) {
      const { indice, total } = ocorrenciasAte(m.index, normalizarComMapa(texto).norm);
      out.push({ tipo, texto, ocorrencia: indice, totalNaMateria: total });
    }
  }

  // Titulo de secao dentro da materia (o editor usa h4, que sai em negrito no
  // site). Entra como marcacao para voltar como <h4> no corpo traduzido.
  const titulos = /<(h[2-6])\b[^>]*>([\s\S]*?)<\/\1>/gi;
  while ((m = titulos.exec(body))) {
    const tipo = m[1].toLowerCase() as SpanFormatado["tipo"];
    const texto = limpar(m[2]);
    if (texto.length >= 2) {
      const { indice, total } = ocorrenciasAte(m.index, normalizarComMapa(texto).norm);
      out.push({ tipo, texto, ocorrencia: indice, totalNaMateria: total });
    }
  }

  const link = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = link.exec(body))) {
    const href = m[1].trim();
    const texto = limpar(m[2]);
    if (texto.length >= 2 && /^https?:\/\//i.test(href)) {
      const { indice, total } = ocorrenciasAte(m.index, normalizarComMapa(texto).norm);
      out.push({ tipo: "a", texto, href, ocorrencia: indice, totalNaMateria: total });
    }
  }
  return out;
}

// Diferencas que aparecem entre o HTML e o texto do modelo: aspas e apostrofos
// tipograficos, travessao, reticencias, nbsp e espacos repetidos. Normaliza
// essas variacoes guardando, para cada caractere normalizado, a posicao
// correspondente no texto original.
const EQUIV_BUSCA: Record<string, string> = {
  "\u201c": '"',
  "\u201d": '"',
  "\u2018": "'",
  "\u2019": "'",
  "\u2013": "-",
  "\u2014": "-",
  "\u00a0": " ",
  "\u2026": "...",
};

function normalizarComMapa(s: string): { norm: string; mapa: number[] } {
  let norm = "";
  const mapa: number[] = [];
  let emEspaco = true; // comeca true para cortar espaco inicial
  for (let i = 0; i < s.length; i++) {
    const c = EQUIV_BUSCA[s[i]] ?? s[i];
    if (/^\s$/.test(c)) {
      if (emEspaco) continue;
      norm += " ";
      mapa.push(i);
      emEspaco = true;
      continue;
    }
    emEspaco = false;
    for (const ch of c) {
      norm += ch;
      mapa.push(i);
    }
  }
  return { norm, mapa };
}

// O trecho [ini, fim) ocupa a linha toda? Ignora emoji, marcador e espaco
// antes, e pontuacao depois: "🏀 FlaBasquete" e "Destaques:" contam.
function linhaInteira(corpo: string, ini: number, fim: number): boolean {
  const iniLinha = corpo.lastIndexOf("\n", ini - 1) + 1;
  let fimLinha = corpo.indexOf("\n", fim);
  if (fimLinha < 0) fimLinha = corpo.length;
  const antes = corpo.slice(iniLinha, ini);
  const depois = corpo.slice(fim, fimLinha);
  return /^[\s\p{P}\p{S}]*$/u.test(antes) && /^[\s\p{P}]*$/u.test(depois);
}

export function aplicarFormatacao(corpo: string, spans: SpanFormatado[]): string {
  if (!corpo || spans.length === 0) return corpo;
  const { norm, mapa } = normalizarComMapa(corpo);
  const insercoes: { ini: number; fim: number; abre: string; fecha: string }[] = [];
  const ocupados: [number, number][] = [];
  const vistos = new Set<string>();

  // Do trecho mais longo para o mais curto: o titulo de secao inteiro vence o
  // pedaco dele que tambem aparece marcado.
  for (const sp of [...spans].sort((a, b) => b.texto.length - a.texto.length)) {
    const chave = `${sp.tipo}|${sp.href ?? ""}|${sp.texto}|${sp.ocorrencia ?? ""}`;
    if (vistos.has(chave)) continue;
    vistos.add(chave);

    const agulha = normalizarComMapa(sp.texto).norm;
    if (agulha.length < 2) continue;

    const ocorrencias: number[] = [];
    for (let i = norm.indexOf(agulha); i >= 0; i = norm.indexOf(agulha, i + 1)) {
      ocorrencias.push(i);
    }
    if (ocorrencias.length === 0) continue;

    // Com mais de uma ocorrencia, so vale a que ocupa a linha inteira: e o
    // titulo de secao ("FlaBasquete" em "🏀 FlaBasquete"), nao a mesma palavra
    // citada no meio de outro paragrafo. Se nenhuma ou mais de uma se
    // encaixar, deixa sem formatacao em vez de marcar o lugar errado.
    const escolhida =
      ocorrencias.length === 1
        ? ocorrencias[0]
        : (() => {
            // Mesma quantidade de aparicoes na materia e no corpo: a n-esima
            // aqui e a n-esima la. E assim que o 2o link de um texto que se
            // repete ("FlamengoTV") encontra o lugar certo.
            if (
              sp.totalNaMateria === ocorrencias.length &&
              sp.ocorrencia !== undefined &&
              sp.ocorrencia < ocorrencias.length
            ) {
              return ocorrencias[sp.ocorrencia];
            }
            const sozinhas = ocorrencias.filter((o) =>
              linhaInteira(corpo, mapa[o], mapa[o + agulha.length - 1] + 1)
            );
            return sozinhas.length === 1 ? sozinhas[0] : -1;
          })();
    if (escolhida < 0) continue;

    const ini = mapa[escolhida];
    const fim = mapa[escolhida + agulha.length - 1] + 1;
    // Nao atravessa quebra de paragrafo (viraria tag aberta em dois <p>)
    // nem trecho que ja recebeu formatacao.
    if (corpo.slice(ini, fim).includes("\n")) continue;
    if (ocupados.some(([a, b]) => ini < b && fim > a)) continue;

    ocupados.push([ini, fim]);
    insercoes.push(
      sp.tipo === "a"
        ? { ini, fim, abre: `<a href="${sp.href}">`, fecha: "</a>" }
        : { ini, fim, abre: `<${sp.tipo}>`, fecha: `</${sp.tipo}>` }
    );
  }

  let out = corpo;
  // De tras para frente: as posicoes anteriores continuam validas.
  for (const ins of insercoes.sort((a, b) => b.ini - a.ini)) {
    out =
      out.slice(0, ins.ini) +
      ins.abre +
      out.slice(ins.ini, ins.fim) +
      ins.fecha +
      out.slice(ins.fim);
  }
  return out;
}

// Alinhamento dominante dos blocos de texto da materia. O editor do CMS grava
// style="text-align: justify" em cada paragrafo; como o alinhamento nao da
// para mapear paragrafo a paragrafo entre idiomas (a contagem diverge), vale o
// que predomina na materia inteira.
export function alinhamentoDominante(html: string): string | null {
  const body = corpoDaMateria(html);
  if (!body) return null;
  const contagem: Record<string, number> = {};
  const re = /<(?:p|h[1-6]|li|blockquote)\b[^>]*style="[^"]*text-align:\s*(justify|center|right)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const a = m[1].toLowerCase();
    contagem[a] = (contagem[a] ?? 0) + 1;
  }
  const par = Object.entries(contagem).sort((x, y) => y[1] - x[1])[0];
  return par ? par[0] : null;
}

function ogImage(html: string): string | null {
  return (
    html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1] ??
    html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/i)?.[1] ??
    null
  );
}

// --- Guia de tom --------------------------------------------------------
// As URLs de referencia so existem como lista de links no prompt: quem tenta
// abri-las e o agente, e em ~5% das materias elas voltam 403/429 (bloqueio de
// IP de datacenter nos sites dos clubes). Nessas, a calibragem some e o texto
// sai generico. Alem disso, Manchester United e Racing renderizam por
// JavaScript: 4 das 19 referencias nao entregam texto nenhum nem quando
// respondem 200.
//
// Por isso o tom vai junto no prompt, escrito a partir da leitura dessas
// mesmas referencias (out/2026). Isso nao substitui os links; e a garantia de
// que a calibragem existe mesmo quando eles nao abrem.
const GUIA_TOM_EN = [
  "GUIA DE TOM (EN) — extraido das referencias (Liverpool, Man City, Arsenal):",
  "- Lead de uma frase, factual, com resultado e contexto: \"Pep Guardiola's last game as Manchester City manager ended in a 2-1 defeat to Aston Villa on an emotional day at the Etihad Stadium.\"",
  "- Clube no plural: \"Flamengo have won\", \"Flamengo travel to\", \"the side are\". Nunca \"Flamengo has\".",
  "- Apelido Rubro-Negro preservado como nome proprio; alternativas naturais sao \"the club\" e \"Jardim's men/side\". Nao use apelidos brasileiros opacos (Mengao, Mais Querido, Peixe) em ingles.",
  "- Placar como \"a 2-1 win\" / \"a 2-1 defeat\"; confronto em titulo com \"v\": \"Flamengo v Santos: Team news\".",
  "- Data e hora por extenso com fuso: \"Sunday August 9\", \"7.30pm BRT\".",
  "- Vocabulario: head coach, squad, fixture, campaign, matchday, silverware, season ticket holders, clinch, unbeaten run.",
  "- Aproveitamento de pontos NAO e \"conversion rate\" (isso e finalizacao): use \"took 64.3% of the available points\" ou \"points tally\".",
  "- Gols marcados sao \"goals scored\"; \"goal difference\" e saldo — nao troque um pelo outro.",
  "- Paragrafos curtos, piramide invertida, aspas duplas no corpo.",
].join("\n");

const GUIA_TOM_ES = [
  "GUIA DE TOM (ES, rioplatense) — extraido das referencias (Boca, Independiente, Racing):",
  "- Lead de uma frase resumindo: \"Boca perdio 1-0 ante Universidad Catolica y jugara la Copa Sudamericana en el segundo semestre.\"",
  "- Use \"ante\" para adversario (\"perdio 1-0 ante\", \"el reves ante Quimsa\"), nao \"contra\".",
  "- Rodada e \"fecha\" (\"la 15a fecha\"), nao \"jornada\".",
  "- Placar: \"gano 94-83\", \"le gano 2-1 a Tigre\", \"quedo tercero en su zona\".",
  "- Apelidos do clube sao nomes proprios: \"Rubro-Negro\" e \"Mengao\" (com til). Nunca \"Rojo-Negro\", \"rojinegro\" nem \"el Rojo\" — este ultimo e o Independiente.",
  "- Nomes proprios de competicao e estadio ficam: Maracana, Libertadores, Brasileirao, Carioca. Traduza so a parte generica (Copa, Campeonato).",
  "- Escalacao no formato das referencias: \"Leonardo Jardim dispuso esta formacion: Rossi; Varela, Leo Pereira...\" (ponto e virgula separando as linhas).",
  "- Estatistica entre parenteses junto ao nome: \"el guardia Michael Smith (22 puntos)\".",
  "- Tom semiformal e narrativo, sem exagero: \"numeros expresivos\", nao \"numeros de ensueno\".",
  "- Evite calcos do portugues: \"ha sacudido las redes\" ou \"ha marcado\", nunca \"ha balanceado las redes\"; \"segunda rueda\", nao \"segundo turno\".",
].join("\n");

async function processarUrl(
  url_origem: string,
  refsEn: string[],
  refsEs: string[],
  jobId: string
) {
  const limitePagina = limiteDeTempo(TIMEOUT_PAGINA_MS);
  let pageRes: Response;
  try {
    pageRes = await fetch(url_origem, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; FlaNewsBot/1.0)",
        Accept: "text/html",
      },
      signal: limitePagina.signal,
    });
  } catch (e: any) {
    if (ehAborto(e)) {
      throw new Error(
        `A pagina nao respondeu em ${Math.round(TIMEOUT_PAGINA_MS / 1000)}s`
      );
    }
    throw e;
  } finally {
    limitePagina.cancelar();
  }
  if (!pageRes.ok) {
    throw new Error(
      `URL retornou HTTP ${pageRes.status} — pagina nao encontrada ou inacessivel`
    );
  }
  const html = await pageRes.text();
  if (html.length < 500) {
    throw new Error(
      `HTML muito curto (${html.length} chars) — pagina vazia ou bloqueada`
    );
  }

  const cleanedHtml = limparHtml(html).slice(0, 80000);
  const imagensInline = extrairImagensInline(html);
  const capaOg = ogImage(html);
  // O site responde 200 mesmo quando a materia nao existe mais (slug trocado
  // ou despublicada), servindo uma tela "Not found". Sem checar isso, a
  // materia entraria vazia na fila.
  if (/<title>\s*Not found\s*<\/title>/i.test(html)) {
    throw new Error(
      "A pagina respondeu 'Not found'. A materia pode ter sido despublicada ou " +
        "ter mudado de endereco. Confira a URL no site."
    );
  }

  const spansFormatados = extrairSpansFormatados(html);
  const alinhamento = alinhamentoDominante(html);

  // Sem o corpo localizado, toda a camada deterministica (imagem, video,
  // negrito, legenda, alinhamento) sai vazia e a traducao ainda assim
  // "funciona" — foi assim que a troca de classes do site passou dias sem ser
  // notada. Entao isso vira aviso visivel na avaliacao.
  const corpoLocalizado = corpoDaMateria(html) !== null;
  const avisoEstrutura = corpoLocalizado
    ? ""
    : "ATENCAO: o corpo da materia nao foi localizado no HTML da pagina (o " +
      "site pode ter mudado a marcacao). Imagens, video, negrito, legendas e " +
      "alinhamento NAO foram extraidos desta materia.";

  // group_id determinístico e estavel: se a URL ja foi processada antes,
  // reutiliza o group_id existente para nao duplicar a noticia
  // (o componente de data mudaria o id a cada reprocessamento em outro dia).
  const { data: existente } = await supabase
    .from("noticias")
    .select("group_id")
    .eq("url_origem", url_origem)
    .maybeSingle();

  const hash6 = await sha6(url_origem);
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const tempSlug =
    slugify(url_origem.split("/").pop() ?? "noticia") || "noticia";
  const group_id =
    existente?.group_id ?? `flanews_${today}_${tempSlug.slice(0, 40)}_${hash6}`;

  // PARTE 1: Extracao
  // O titulo de destaque e opcional: se vier vazio, o CMS usa o titulo normal.
  const instrucaoApelidos =
    'APELIDOS DO CLUBE: sao nomes proprios e nao se traduzem. Em espanhol e ' +
    'ingles escreva sempre "Rubro-Negro" (nunca "Rojo-Negro", "rojinegro" ou ' +
    '"Red-Black") e "Mengao" com til: "Mengão". Nao chame o Flamengo de ' +
    '"el Rojo" em espanhol — esse e o apelido do Independiente.';
  // Nome de clube saiu traduzido ("Corinthians Union", "Unión Corinthians") e o
  // erro foi junto para a URL. Clube estrangeiro nao copia o nome em portugues:
  // "Bayern de Munique" em ingles e "Bayern Munich".
  const instrucaoClubes =
    "NOMES DE CLUBES (regra dura): nome de clube nunca se traduz, seja o " +
    "Flamengo, seja o adversario, em qualquer modalidade e em todos os campos.\n" +
    'ERRADO: "União Corinthians" -> en "Corinthians Union" ou es "Unión Corinthians".\n' +
    'CERTO: "União Corinthians" nas duas linguas, com o acento.\n' +
    "Clube brasileiro fica exatamente como esta em portugues: Atlético-MG, " +
    "São Paulo, Vitória, Juventude, Internacional, Minas Tênis Clube, " +
    "Sesc-RJ Flamengo, Flamengo/Maricá. Na url_personalizada o nome tambem nao " +
    'se traduz, so perde o acento: "uniao-corinthians". Clube estrangeiro usa ' +
    "o proprio nome, nunca uma traducao palavra por palavra: " +
    '"Bayern de Munique" -> en "Bayern Munich". Selecao nacional nao e clube e ' +
    "segue traduzida normalmente.";
  const instrucaoFidelidade =
    "FIDELIDADE DO TITULO (regra dura): o titulo e o titulo de destaque " +
    "traduzidos nao podem conter nenhum numero, nome ou adjetivo que nao " +
    "esteja no titulo em portugues. Se o titulo em portugues nao traz o " +
    "placar, a traducao tambem nao traz, mesmo que o placar esteja no corpo.\n" +
    "ERRADO: pt \"Flamengo vence o Caxias e conquista segunda vitoria\" -> es " +
    '"Flamengo gano 77-59 ante Caxias..." (placar inventado).\n' +
    'CERTO: es "Flamengo vence a Caxias y logra su segunda victoria".\n' +
    "Tambem nao acrescente adjetivo de avaliacao que nao exista no original " +
    '(crise, historico, convincente, brilhante). Reformatar o que ja existe e ' +
    'permitido: "02/11 a 08/11" -> "November 2-8". No corpo, nenhum dado novo.';
  const instrucaoDestaque =
    'TITULO DE DESTAQUE: o campo "titulo_destaque" e uma versao curta do ' +
    'titulo para banner, de ate 60 caracteres, no idioma daquela versao, sem ' +
    'ponto final. Se nao der para ' +
    'encurtar sem perder o sentido, devolva string vazia.';
  const userMsg1 = `URL: ${url_origem}\n\n${instrucaoDestaque}\n\nHTML:\n${cleanedHtml}`;
  const parte1 = await chamarClaude(
    SISTEMA_EXTRACAO,
    userMsg1,
    ESQUEMA_EXTRACAO,
    "low"
  );

  const ptBR = parte1.versao;
  if (!ptBR?.titulo || !ptBR?.corpo || ptBR.corpo.length < 50) {
    throw new Error(
      `Extracao incompleta — titulo="${ptBR?.titulo ?? ""}", corpo=${ptBR?.corpo?.length ?? 0} chars. A pagina pode nao ser uma noticia valida.`
    );
  }

  // Reaplica negrito/italico/links no pt-BR antes da traducao: o texto que o
  // modelo recebe ja vai com as tags, o que da chance de EN e ES voltarem
  // formatados tambem.
  if (ptBR?.corpo) {
    ptBR.corpo = aplicarFormatacao(ptBR.corpo, spansFormatados);
  }

  await supabase
    .from("jobs_traducao")
    .update({
      fase: "traducao",
      group_id,
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId);

  // PARTE 2: Traducao
  const instrucaoFormatacao =
    "FORMATACAO: o corpo em pt-BR pode conter as tags <strong>, <em>, <u>, " +
    '<a href="...">, <br> e titulos de secao <h2> a <h6>. Mantenha cada uma ' +
    "delas em volta do trecho equivalente na traducao, sem acrescentar outras " +
    "tags e sem traduzir o endereco dos links. Um titulo de secao continua " +
    "sendo titulo de secao na traducao, com a mesma tag.";
  const legendasPt = imagensInline.map((i) => i.caption ?? "");
  const instrucaoLegendas = legendasPt.some((l) => l)
    ? "LEGENDAS DAS IMAGENS: traduza as legendas numeradas abaixo e devolva no " +
      'campo "legendas": { "en": ["..."], "es": ["..."] }, na MESMA ordem e com ' +
      "a mesma quantidade de itens (use string vazia onde a legenda estiver " +
      "vazia). Credito de foto se mantem: so traduza a parte descritiva.\n" +
      legendasPt.map((l, i) => `${i}: ${l}`).join("\n")
    : "";
  // O modelo nao abre links: as URLs entram so para dizer quais sao os
  // veiculos, e o tom vem dos guias.
  const userMsg2 = `Noticia em portugues (JSON):\n${JSON.stringify(ptBR)}\n\n${instrucaoFormatacao}\n\n${instrucaoFidelidade}\n\n${instrucaoDestaque}\n\n${instrucaoApelidos}\n\n${instrucaoClubes}\n\n${instrucaoLegendas}\n\n${GUIA_TOM_EN}\n\n${GUIA_TOM_ES}\n\nVeiculos de referencia EN:\n${refsEn.join("\n") || "(nenhum)"}\n\nVeiculos de referencia ES:\n${refsEs.join("\n") || "(nenhum)"}`;
  const traducao = await chamarClaude(
    SISTEMA_TRADUCAO,
    userMsg2,
    ESQUEMA_TRADUCAO,
    "medium"
  );

  // O portugues vem direto da extracao: a traducao nao passa por cima dele.
  const parte2: any = {
    group_id,
    url_origem,
    publicado_em: parte1.publicado_em,
    imagens: parte1.imagens,
    legendas: traducao.legendas,
    versoes: {
      "pt-BR": ptBR,
      en: traducao.versoes.en,
      es: traducao.versoes.es,
    },
    notas_extracao:
      [avisoEstrutura, parte1.notas_extracao, traducao.notas_extracao]
        .filter(Boolean)
        .join("\n") || null,
  };
  // Substitui as imagens inline do modelo pelas extraidas do HTML, que trazem
  // posicao e atributos. A capa segue vindo do modelo; se ele nao marcar uma,
  // usa o og:image da pagina.
  const capaModelo = (parte2.imagens ?? []).find((i: any) => i.role === "cover");
  const capa = capaModelo ?? (capaOg ? { url: capaOg, caption: null, role: "cover" } : null);
  // Legendas traduzidas voltam como arrays na mesma ordem das midias inline.
  const legendasTraduzidas = (idioma: string): string[] => {
    const l = parte2.legendas?.[idioma];
    return Array.isArray(l) ? l.map((x: unknown) => (typeof x === "string" ? x : "")) : [];
  };
  const legEn = legendasTraduzidas("en");
  const legEs = legendasTraduzidas("es");
  parte2.imagens = [
    ...(capa ? [{ ...capa, role: "cover" }] : []),
    ...imagensInline.map((i, idx) => ({
      ...i,
      role: i.role ?? "inline",
      caption_en: legEn[idx] || null,
      caption_es: legEs[idx] || null,
    })),
  ];
  parte2.alinhamento_corpo = alinhamento;
  // A instrucao de fidelidade nao segura sozinha (o espanhol voltou a por o
  // placar no titulo mesmo com a regra escrita). Entao a violacao vira aviso
  // visivel na avaliacao, em vez de passar batido para o CMS.
  const titulosComDadoNovo = (() => {
    const pt = parte2.versoes?.["pt-BR"];
    if (!pt) return [];
    const numerosPt = new Set(
      `${pt.titulo ?? ""} ${pt.titulo_destaque ?? ""}`.match(/\d+/g) ?? []
    );
    const achados: string[] = [];
    for (const idioma of ["en", "es"]) {
      const v = parte2.versoes?.[idioma];
      if (!v) continue;
      for (const campo of ["titulo", "titulo_destaque"]) {
        const novos = (String(v[campo] ?? "").match(/\d+/g) ?? []).filter(
          (n: string) => !numerosPt.has(n)
        );
        if (novos.length) achados.push(`${idioma}.${campo}: ${novos.join(", ")}`);
      }
    }
    return achados;
  })();
  if (titulosComDadoNovo.length) {
    const aviso =
      "ATENCAO: o titulo traduzido traz numero que nao esta no titulo em " +
      `portugues (${titulosComDadoNovo.join(" | ")}). Confira se nao foi ` +
      "acrescentada informacao que o original nao tem.";
    parte2.notas_extracao = [aviso, parte2.notas_extracao ?? ""].filter(Boolean).join("\n");
  }

  await persistir(parte2);
  return { group_id: parte2.group_id };
}

// A instrucao no prompt pede a forma certa dos apelidos; isto aqui garante.
// So trata o que foi observado na saida em espanhol: "Rojo-Negro" e
// "rojinegro" (traducao literal de Rubro-Negro) e "Mengao" sem o til. Como
// toda materia e sobre o Flamengo, o apelido solto no texto e sempre dele.
// Nao mexe em "el Rojo", que tambem e apelido do Independiente: ali a
// correcao depende do contexto e fica so no prompt.
export function normalizarApelidos(texto: string): string {
  if (!texto) return texto;
  const rubro = (r: string, fim: string) =>
    r === "R" ? `Rubro-Negr${fim}` : `rubro-negr${fim}`;
  return texto
    .replace(/\b([Rr])ojo-[Nn]egr([oa]s?)\b/g, (_, r, fim) => rubro(r, fim))
    .replace(/\b([Rr])oji-?negr([oa]s?)\b/g, (_, r, fim) => rubro(r, fim))
    .replace(/\bMengao\b/g, "Mengão");
}

// O titulo de destaque e opcional e vem de um campo extra pedido no texto do
// prompt: aceita so string curta. Titulo longo demais (o agente devolvendo o
// titulo inteiro) e tratado como ausente, porque o CMS ja cai no titulo
// normal quando o campo fica vazio.
const LIMITE_DESTAQUE = 90;

function tituloDestaque(v: any): string | null {
  const t = typeof v?.titulo_destaque === "string" ? v.titulo_destaque.trim() : "";
  if (!t || t.length > LIMITE_DESTAQUE) return null;
  return t;
}

async function persistir(data: any) {
  const { group_id, url_origem, publicado_em, imagens, versoes, notas_extracao } = data;
  const alinhamento_corpo = data.alinhamento_corpo ?? null;

  await supabase.from("noticias").upsert({
    group_id,
    url_origem,
    publicado_em: publicado_em ?? null,
    notas_extracao: notas_extracao ?? null,
    alinhamento_corpo,
    updated_at: new Date().toISOString(),
  });

  await supabase.from("versoes").delete().eq("group_id", group_id);
  const versoesRows = Object.entries(versoes ?? {}).map(
    ([idioma, v]: any) => ({
      group_id,
      idioma,
      titulo: normalizarApelidos(v.titulo ?? ""),
      subtitulo: v.subtitulo ? normalizarApelidos(v.subtitulo) : null,
      corpo: normalizarApelidos(v.corpo ?? ""),
      descricao: normalizarApelidos(v.descricao ?? ""),
      palavras_chave: (v.palavras_chave ?? []).map((k: string) =>
        normalizarApelidos(k)
      ),
      // A URL fica de fora: o slug nao leva acento nem segue o apelido.
      url_personalizada: limparCaminho(v.url_personalizada ?? ""),
      categoria: v.categoria ?? "",
      titulo_destaque: tituloDestaque(v),
    })
  );
  if (versoesRows.length) await supabase.from("versoes").insert(versoesRows);

  await supabase.from("imagens").delete().eq("group_id", group_id);
  const imagensRows = (imagens ?? []).map((img: any, i: number) => ({
    group_id,
    url: img.url,
    caption: img.caption ?? null,
    role: img.role ?? "inline",
    ordem: i,
    posicao: img.posicao ?? null,
    atributos: img.atributos ?? null,
    caption_en: img.caption_en ?? null,
    caption_es: img.caption_es ?? null,
  }));
  if (imagensRows.length) await supabase.from("imagens").insert(imagensRows);
}

async function runWatchdog() {
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from("jobs_traducao")
    .update({
      status: "erro",
      mensagem_erro: "Timeout: processamento excedeu 10 minutos",
      updated_at: new Date().toISOString(),
    })
    .eq("status", "processando")
    .lt("updated_at", tenMinAgo)
    .select("id");

  // Se a corrente de processamento morreu (ha jobs na fila mas nenhum
  // processando), religa a corrente — sem isso jobs ficavam presos em
  // "fila" para sempre apos uma falha da function.
  const [{ count: emFila }, { count: processando }] = await Promise.all([
    supabase
      .from("jobs_traducao")
      .select("id", { count: "exact", head: true })
      .eq("status", "fila"),
    supabase
      .from("jobs_traducao")
      .select("id", { count: "exact", head: true })
      .eq("status", "processando"),
  ]);
  if ((emFila ?? 0) > 0 && (processando ?? 0) === 0) {
    triggerNext();
  }

  return (data ?? []).length;
}

// Self-invocation: triggers processing of next job in background
function triggerNext() {
  const fnUrl = `${SUPABASE_URL}/functions/v1/processar-noticia`;
  const promise = fetch(fnUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "processar-proximo" }),
  }).catch(() => {});
  // Keep the fetch alive after response is sent
  if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
    EdgeRuntime.waitUntil(promise);
  }
}

// Tenta reivindicar o proximo job da fila. Com workers em paralelo, dois
// podem selecionar o mesmo candidato; o perdedor tenta o proximo em vez de
// encerrar sua corrente (o que degradaria o paralelismo para 1).
async function claimProximoJob(): Promise<{ id: string; url_origem: string } | null> {
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const { data: candidates } = await supabase
      .from("jobs_traducao")
      .select("id, url_origem")
      .eq("status", "fila")
      .order("created_at", { ascending: true })
      .limit(1);

    if (!candidates || candidates.length === 0) return null;

    const job = candidates[0];
    const { data: claimed } = await supabase
      .from("jobs_traducao")
      .update({
        status: "processando",
        fase: "extracao",
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id)
      .eq("status", "fila")
      .select("id");

    if (claimed && claimed.length > 0) return job;
  }
  return null;
}

async function processarProximo(): Promise<{ processed: boolean; group_id?: string; error?: string }> {
  const job = await claimProximoJob();
  if (!job) {
    return { processed: false };
  }

  // Fetch references
  const { data: refs } = await supabase
    .from("referencias_traducao")
    .select("idioma, url")
    .eq("ativo", true);
  const refsEn = (refs ?? []).filter((r) => r.idioma === "en").map((r) => r.url);
  const refsEs = (refs ?? []).filter((r) => r.idioma === "es").map((r) => r.url);

  try {
    const result = await processarUrl(job.url_origem, refsEn, refsEs, job.id);
    await supabase
      .from("jobs_traducao")
      .update({
        status: "concluido",
        group_id: result.group_id,
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);
    return { processed: true, group_id: result.group_id };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    await supabase
      .from("jobs_traducao")
      .update({
        status: "erro",
        mensagem_erro: msg,
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);
    return { processed: true, error: msg };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    assertSecrets();
    const body = await req.json();

    // Watchdog: mark stuck jobs as error
    if (body.action === "watchdog") {
      const count = await runWatchdog();
      return respond({ ok: true, timed_out: count });
    }

    // Limpar jobs by status
    if (body.action === "limpar") {
      const filter = body.filter ?? "erro";
      if (filter === "todos") {
        await supabase
          .from("jobs_traducao")
          .delete()
          .neq("id", "00000000-0000-0000-0000-000000000000");
      } else {
        await supabase.from("jobs_traducao").delete().eq("status", filter);
      }
      return respond({ ok: true, action: "limpar", filter });
    }

    // Cancelar job
    if (body.action === "cancelar" && body.job_id) {
      await supabase
        .from("jobs_traducao")
        .update({
          status: "erro",
          mensagem_erro: "Cancelado pelo usuario",
          updated_at: new Date().toISOString(),
        })
        .eq("id", body.job_id);
      return respond({ ok: true });
    }

    // Reprocessar: move job back to queue
    if (body.action === "reprocessar" && body.job_id) {
      await supabase
        .from("jobs_traducao")
        .update({
          status: "fila",
          fase: "extracao",
          mensagem_erro: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", body.job_id);
      triggerNext();
      return respond({ ok: true });
    }

    // Processar proximo: picks 1 job from queue, processes it, then chains
    if (body.action === "processar-proximo") {
      const result = await processarProximo();
      // If we processed one, trigger next in chain
      if (result.processed) {
        triggerNext();
      }
      return respond({ ok: true, ...result });
    }

    // Enfileirar: insert all URLs as jobs in bulk, then trigger processing
    if (body.action === "enfileirar" && Array.isArray(body.urls)) {
      const urls: string[] = body.urls.filter(
        (u: string) => typeof u === "string" && u.startsWith("http")
      );
      if (urls.length === 0) {
        return respond({ error: "Nenhuma URL valida" }, 400);
      }

      // Dedup: dentro do proprio lote e contra jobs ja na fila/processando
      const unicas = [...new Set(urls)];
      const { data: ativos } = await supabase
        .from("jobs_traducao")
        .select("url_origem")
        .in("status", ["fila", "processando"]);
      const emAndamento = new Set((ativos ?? []).map((j) => j.url_origem));
      const novas = unicas.filter((u) => !emAndamento.has(u));

      if (novas.length === 0) {
        return respond({
          ok: true,
          enqueued: 0,
          skipped: urls.length,
        });
      }

      const rows = novas.map((url) => ({
        url_origem: url,
        status: "fila",
        fase: "extracao",
      }));
      const { data, error } = await supabase
        .from("jobs_traducao")
        .insert(rows)
        .select("id, url_origem");
      if (error) {
        return respond({ error: error.message }, 500);
      }

      // Dispara ate 3 correntes em paralelo para dar vazao a lotes grandes
      const paralelismo = Math.min(3, (data ?? []).length);
      for (let i = 0; i < paralelismo; i++) {
        triggerNext();
      }
      return respond({
        ok: true,
        enqueued: (data ?? []).length,
        skipped: urls.length - novas.length,
      });
    }

    // Legacy: single URL direct processing (kept for backward compat)
    const url: string = body.url ?? body.urls?.[0];
    if (!url) {
      return respond({ error: "Nenhuma URL fornecida" }, 400);
    }

    // Enqueue single + process
    const { data: job } = await supabase
      .from("jobs_traducao")
      .insert({ url_origem: url, fase: "extracao", status: "fila" })
      .select("id")
      .maybeSingle();

    if (job) {
      await supabase
        .from("jobs_traducao")
        .update({ status: "processando", updated_at: new Date().toISOString() })
        .eq("id", job.id);

      const { data: refs } = await supabase
        .from("referencias_traducao")
        .select("idioma, url")
        .eq("ativo", true);
      const refsEn = (refs ?? []).filter((r) => r.idioma === "en").map((r) => r.url);
      const refsEs = (refs ?? []).filter((r) => r.idioma === "es").map((r) => r.url);

      try {
        const result = await processarUrl(url, refsEn, refsEs, job.id);
        await supabase
          .from("jobs_traducao")
          .update({
            status: "concluido",
            group_id: result.group_id,
            updated_at: new Date().toISOString(),
          })
          .eq("id", job.id);
        return respond({ ok: true, group_id: result.group_id });
      } catch (e: any) {
        const msg = String(e?.message ?? e).slice(0, 500);
        await supabase
          .from("jobs_traducao")
          .update({
            status: "erro",
            mensagem_erro: msg,
            updated_at: new Date().toISOString(),
          })
          .eq("id", job.id);
        return respond({ ok: false, error: msg });
      }
    }

    return respond({ error: "Falha ao criar job" }, 500);
  } catch (e: any) {
    return respond({ error: String(e?.message ?? e) }, 500);
  }
});
