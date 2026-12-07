/**
 * Romanian function words — articles, pronouns, prepositions, conjunctions,
 * and the closed auxiliaries a fi / a avea (spec 18).
 *
 * Same idea as the English and Spanish lists: grammatical words, not a
 * frequency list and not a CEFR list. Single-letter words (`o`, `a`, `e`)
 * are already dropped by the tokenizer and are not here.
 *
 * A few forms are also ordinary words, so they stay out on purpose:
 * `era` (era), `fii` (sons), `da` (to give), `fură` (they steal), `iar` (again).
 */
const WORDS = [
  // articles, including the possessive and demonstrative articles
  "un", "niște", "unui", "unei", "unor",
  "cel", "cea", "cei", "cele",
  "al", "ai", "ale",
  // personal pronouns and clitics
  "eu", "tu", "el", "ea", "noi", "voi", "ei", "ele",
  "dumneavoastră", "dumneata", "dumnealui", "dumneaei", "dumnealor",
  "dânsul", "dânsa", "dânșii", "dânsele",
  "mine", "tine", "sine",
  "mă", "te", "se", "ne", "vă", "îl", "îi", "le", "îmi", "îți", "își", "lui",
  // possessives
  "meu", "mea", "mei", "mele",
  "tău", "ta", "tăi", "tale",
  "său", "sa", "săi", "sale",
  "nostru", "noastră", "noștri", "noastre",
  "vostru", "voastră", "voștri", "voastre",
  // demonstratives
  "acest", "această", "acești", "aceste",
  "acesta", "aceasta", "aceștia", "acestea",
  "acel", "acea", "acei", "acele",
  "acela", "aceea", "aceia", "acelea",
  "ăsta", "asta", "ăștia", "astea",
  "ăla", "aia", "ăia", "alea",
  // relatives and interrogatives
  "care", "ce", "cine", "cui",
  "căruia", "cărei", "cărora",
  "cât", "câtă", "câți", "câte",
  "unde", "când", "cum",
  // indefinites
  "ceva", "cineva", "altceva", "altcineva",
  "nimeni", "nimic", "fiecare",
  "orice", "oricine", "oricui", "oriunde", "oricând", "oricum",
  "unul", "una", "unii", "unele",
  "vreun", "vreo",
  "niciun", "nicio",
  "tot", "toată", "toți", "toate",
  // prepositions
  "de", "din", "dintre", "pe", "cu", "spre", "către", "la", "în",
  "prin", "pentru", "fără", "sub", "peste", "între", "după", "lângă",
  "contra", "asupra", "până", "dinspre", "despre", "înspre", "printre",
  "împotriva",
  // conjunctions — not iar, which is also "again"
  "și", "sau", "ori", "dar", "însă", "ci", "că", "ca",
  "deoarece", "fiindcă", "deși", "dacă", "nici", "precum", "încât", "totuși",
  // the subjunctive particle, negation, and the grammatical adverbs
  "să", "nu", "mai", "foarte", "deja", "doar", "numai", "așa", "prea", "atât",
  // a fi — not era (era), fii (sons), or fură (they steal)
  "fi", "sunt", "ești", "este", "suntem", "sunteți",
  "eram", "erai", "erați", "erau",
  "fost", "fiind", "fie", "fiți",
  "fuse", "fu", "fusesem", "fusese",
  // a avea
  "avea", "am", "ai", "are", "avem", "aveți", "au", "ați",
  "aveam", "aveai", "aveați", "aveau",
  "avut", "având", "avu",
] as const;

export const ROMANIAN_STOPWORDS: ReadonlySet<string> = new Set(WORDS);
