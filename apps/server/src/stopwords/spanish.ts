/**
 * Spanish function words — articles, pronouns, prepositions, conjunctions,
 * and the closed auxiliaries ser / estar / haber (spec 17).
 *
 * Same idea as the English list: grammatical words, not a frequency list and
 * not a CEFR list. Single-letter words (`y`, `o`, `a`) are already dropped by
 * the tokenizer and are not here.
 *
 * A few auxiliary forms are also ordinary nouns, so they stay out on purpose:
 * `sea` (sea), `era` / `eras` (era), `estado` (state). `como` stays out too —
 * it is both "I eat" and "as".
 */
const WORDS = [
  // articles
  "el", "la", "los", "las", "lo",
  "un", "una", "unos", "unas",
  // article contractions
  "al", "del",
  // personal pronouns
  "yo", "tú", "él", "ella", "ello", "usted",
  "nosotros", "nosotras", "vosotros", "vosotras", "ustedes", "ellos", "ellas",
  "me", "te", "se", "nos", "os", "le", "les",
  "mí", "ti", "consigo",
  // possessives
  "mi", "mis", "tu", "tus", "su", "sus",
  "nuestro", "nuestra", "nuestros", "nuestras",
  "vuestro", "vuestra", "vuestros", "vuestras",
  // demonstratives
  "este", "esta", "estos", "estas", "esto",
  "ese", "esa", "esos", "esas", "eso",
  "aquel", "aquella", "aquellos", "aquellas", "aquello",
  // relatives and interrogatives
  "que", "quien", "quienes", "cual", "cuales",
  "cuyo", "cuya", "cuyos", "cuyas",
  "qué", "quién", "quiénes", "cuál", "cuáles",
  // indefinites
  "algo", "alguien", "nadie", "nada",
  "ninguno", "ninguna", "ningunos", "ningunas",
  "todo", "toda", "todos", "todas",
  // prepositions
  "de", "en", "por", "para", "con", "sin", "sobre", "entre", "hacia",
  "desde", "hasta", "contra", "según", "durante", "mediante", "tras",
  "ante", "bajo", "vía",
  // conjunctions
  "pero", "sino", "aunque", "porque", "pues", "ni", "si",
  "cuando", "donde", "mientras",
  // negation and the grammatical adverbs that match the English list
  "no", "sí", "ya", "muy", "más", "menos", "también", "tampoco",
  // ser — not sea/era/eras
  "ser", "soy", "eres", "es", "somos", "sois", "son",
  "fui", "fuiste", "fue", "fuimos", "fuisteis", "fueron",
  "éramos", "erais", "eran",
  "sido", "siendo",
  // estar — not estado
  "estar", "estoy", "estás", "está", "estamos", "estáis", "están",
  "estaba", "estabas", "estábamos", "estabais", "estaban",
  "estuve", "estuviste", "estuvo", "estuvimos", "estuvisteis", "estuvieron",
  "estando",
  // haber
  "haber", "he", "has", "ha", "hemos", "habéis", "han",
  "había", "habías", "habíamos", "habíais", "habían",
  "hube", "hubiste", "hubo", "hubimos", "hubisteis", "hubieron",
  "hay", "habido", "habiendo",
] as const;

export const SPANISH_STOPWORDS: ReadonlySet<string> = new Set(WORDS);
