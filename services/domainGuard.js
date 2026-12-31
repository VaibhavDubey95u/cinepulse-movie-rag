/**
 * Fast, deterministic out-of-domain guard for CinePulse AI.
 * Short-circuits clearly non-movie queries (e.g., "what is array", coding tasks,
 * math expressions, greetings) so we avoid wasted LLM calls and noisy Neo4j searches.
 */

const MOVIE_DOMAIN_HINT_RE =
  /\b(movies?|films?|cinema|watch|watching|recommend\w*|suggest\w*|director\w*|directed|actor\w*|actress\w*|acted|cast|star(?:s|red|ring)?|genres?|themes?|awards?|oscars?|academy\s+award\w*|golden\s+globe\w*|bafta|cannes|sci[\s-]?fi|science\s+fiction|action|drama|comedy|horror|thriller\w*|roman(?:ce|tic)|fantasy|animat(?:ed|ion)|documentar(?:y|ies)|crime|mystery|adventure|western|musical|biopic|noir|plot|ending|sequel|prequel|trilogy|similar|filmography|soundtrack|cinematograph\w*|screenplay|hollywood|bollywood|anime|box\s+office|imdb|rotten\s+tomatoes|mind[\s-]?bending)\b/i;

const VIBE_HINT_RE =
  /\b(thrilling|scary|funny|hilarious|sad|emotional|dark|gritty|uplifting|inspiring|heartwarming|intense|suspense\w*|space|time\s+travel|heist|war|survival|revenge|love|family|friendship|dream\w*|future|dystopian|detective|spy|superhero|robot|alien|zombie|vibe|mood|something\s+like)\b/i;

const CS_CONCEPT_RE =
  /^(?:what\s+(?:is|are)\s+(?:(?:an?|the)\s+)?|define\s+|explain\s+(?:(?:an?|the)\s+)?)(?:arrays?|linked\s*lists?|stacks?|queues?|hash\s*(?:maps?|tables?)|binary\s+(?:search\s+)?trees?|bst|heaps?|tries?|graphs?\s+theory|recursions?|pointers?|variables?|functions?|methods?|classes|objects?|oop|inheritance|polymorphism|encapsulation|abstraction|closures?|promises?|async|await|callbacks?|apis?|rest\s+api|graphql|http|https|tcp|udp|dns|sql|nosql|databases?|dbms|normalization|acid|transactions?|algorithms?|big\s*o|time\s+complexity|space\s+complexity|sorting|(?:bubble|merge|quick|insertion|selection|radix)\s+sort|binary\s+search|dynamic\s+programming|greedy|backtracking|dfs|bfs|dijkstra|docker|kubernetes|git|github|linux|cpu|ram|gpu|compilers?|interpreters?|json|xml|html|css|javascript|typescript|python|java|c\+\+|c#|rust|golang|php|ruby|react|angular|vue|node\.?js|express|strings?|integers?|booleans?|floats?|loops?|for\s+loops?|while\s+loops?|regex|regular\s+expressions?|vector\s+spaces?|matrix\s+multiplication|derivatives?|integrals?|probabilities|calculus|linear\s+algebra)\b/i;

const CODING_TASK_RE =
  /^(?:write|create|generate|debug|fix|implement|refactor|code|build)\s+(?:(?:a|an|the|me\s+a|me\s+an)\s+)?(?:python|java|javascript|typescript|c\+\+|c#|go|rust|sql|bash|powershell|html|css|react|node\.?js|function|script|program|code|algorithm|regex|loop|class|snippet|leetcode)\b/i;

const GENERAL_TRIVIA_RE =
  /^(?:what\s+is\s+the\s+(?:capital|population|weather|temperature|current\s+time|date|distance|currency|area|height)\s+(?:of|in)|who\s+(?:is|was)\s+the\s+(?:president|prime\s+minister|ceo|king|queen|mayor)\s+of|how\s+(?:to|do\s+(?:i|you))\s+(?:cook|bake|install|fix|hack|lose\s+weight|make\s+money|tie\s+a\s+tie)|translate\s+.+\s+(?:to|into)\s+)/i;

const GREETING_RE =
  /^(?:hi|hello|hey|yo|hiya|good\s+(?:morning|afternoon|evening)|howdy|greetings)[!.,\s]*$/i;

const HELP_RE =
  /^(?:help|what\s+can\s+you\s+do|who\s+are\s+you|how\s+do\s+you\s+work)[!.,?\s]*$/i;

const DEFINITIONAL_PREFIX_RE =
  /^(?:what\s+(?:is|are)|how\s+(?:do|does|to)|why\s+(?:is|are|does)|define|explain|difference\s+between|convert|calculate|solve)\b/i;

function isMathExpression(query) {
  const cleaned = query
    .replace(/^(?:what\s+is|calculate|solve|evaluate|compute)\s+/i, "")
    .replace(/\?+$/, "")
    .trim();
  if (!cleaned) return false;
  return /^[\d\s+\-*/%^().=]+$/.test(cleaned) && /[+\-*/%^]/.test(cleaned) && /\d/.test(cleaned);
}

const GUIDE_MESSAGE =
  "I specialize in **movies, directors, actors, genres, themes, and awards**.\n\nTry asking something like:\n- *\"Top 5 Science Fiction movies\"*\n- *\"What movies did Keanu Reeves act in?\"*\n- *\"Recommend a thrilling movie about space and time travel.\"*";

/**
 * Fast pre-LLM check. Returns { isOutOfDomain: boolean, answer?: string, reason?: string }.
 */
function checkOutOfDomainPre(query) {
  const text = String(query || "").trim();
  if (!text) return { isOutOfDomain: false };

  if (GREETING_RE.test(text) || HELP_RE.test(text)) {
    return {
      isOutOfDomain: true,
      reason: "greeting_or_help",
      answer: `Hi! Welcome to **CinePulse AI**. ${GUIDE_MESSAGE}`,
    };
  }

  // Never block queries that clearly reference movie concepts
  if (MOVIE_DOMAIN_HINT_RE.test(text)) {
    return { isOutOfDomain: false };
  }

  if (CS_CONCEPT_RE.test(text)) {
    return {
      isOutOfDomain: true,
      reason: "cs_or_academic_definition",
      answer: `That looks like a programming or technical question, which is outside my movie catalog. ${GUIDE_MESSAGE}`,
    };
  }

  if (CODING_TASK_RE.test(text)) {
    return {
      isOutOfDomain: true,
      reason: "coding_request",
      answer: `I can't help with coding tasks here. ${GUIDE_MESSAGE}`,
    };
  }

  if (isMathExpression(text)) {
    return {
      isOutOfDomain: true,
      reason: "math_expression",
      answer: `I'm built for movie discovery rather than math calculations. ${GUIDE_MESSAGE}`,
    };
  }

  if (GENERAL_TRIVIA_RE.test(text)) {
    return {
      isOutOfDomain: true,
      reason: "general_trivia",
      answer: `That falls outside my movie knowledge base. ${GUIDE_MESSAGE}`,
    };
  }

  return { isOutOfDomain: false };
}

/**
 * Secondary guard after Neo4j entity resolution (zero extra LLM calls).
 * Catches definitional non-movie questions that resolved to zero entities and have no movie/vibe terms.
 */
function checkOutOfDomainPost(query, resolved) {
  const text = String(query || "").trim();
  if (!text) return { isOutOfDomain: false };
  if (resolved?.entities?.length > 0) return { isOutOfDomain: false };
  if (MOVIE_DOMAIN_HINT_RE.test(text) || VIBE_HINT_RE.test(text)) {
    return { isOutOfDomain: false };
  }
  if (DEFINITIONAL_PREFIX_RE.test(text)) {
    return {
      isOutOfDomain: true,
      reason: "unresolved_definitional_query",
      answer: `I couldn't match that to anything in my movie catalog — it sounds outside the movie domain. ${GUIDE_MESSAGE}`,
    };
  }
  return { isOutOfDomain: false };
}

export { checkOutOfDomainPre, checkOutOfDomainPost };
