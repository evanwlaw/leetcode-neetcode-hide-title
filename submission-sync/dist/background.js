"use strict";
(() => {
  // src/core/ids.ts
  var PROBLEM_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  // src/core/messages.ts
  var MAX_CODE_BYTES = 2e5;
  var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  var isId = (v) => typeof v === "string" && v.length <= 150 && PROBLEM_ID.test(v);
  var isIndex = (v) => Number.isInteger(v) && v >= 0 && v <= 1e5;
  var isLanguage = (v) => typeof v === "string" && /^[A-Za-z0-9+#_-]{1,40}$/.test(v);
  var isTag = (v) => typeof v === "string" && /^[\w &+-]{1,60}$/.test(v);
  var isDate = (v) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
  function code(v) {
    if (typeof v !== "string" || v.trim() === "" || v.length > MAX_CODE_BYTES) return void 0;
    return v.toWellFormed();
  }
  function checkNeetCodeEvent(value) {
    if (!isObject(value) || !isId(value.problemId)) return void 0;
    const { problemId } = value;
    if (value.kind === "problem") {
      return {
        kind: "problem",
        problemId,
        ...isTag(value.tag) ? { tag: value.tag } : {},
        ...isIndex(value.historyLength) ? { historyLength: value.historyLength } : {}
      };
    }
    if (value.kind !== "judged") return void 0;
    if (value.accepted === false) return { kind: "judged", problemId, accepted: false };
    const checked = code(value.code);
    if (value.accepted !== true || !checked || !isLanguage(value.language)) return void 0;
    return {
      kind: "judged",
      problemId,
      accepted: true,
      language: value.language.toLowerCase(),
      code: checked,
      ...isDate(value.submittedAt) ? { submittedAt: value.submittedAt } : {}
    };
  }
  function checkLeetCodeEvent(value) {
    if (!isObject(value) || value.kind !== "accepted" || !isId(value.problemId) || !isLanguage(value.language)) return void 0;
    const checked = code(value.code);
    if (!checked) return void 0;
    return { kind: "accepted", problemId: value.problemId, language: value.language.toLowerCase(), code: checked };
  }

  // src/core/github.ts
  var GitHubError = class extends Error {
    code;
    /** When a retry makes sense, for rate limits. */
    retryAt;
    constructor(code2, message, retryAt) {
      super(message);
      this.name = "GitHubError";
      this.code = code2;
      this.retryAt = retryAt;
    }
  };
  var REPO_NOT_FOUND = "GitHub can't find this repo with this token. Either the owner or repo name is wrong, or the token was not given access to it.";
  var GitHubClient = class {
    #token;
    #target;
    #fetch;
    /** Expiry date GitHub reports with each answer, when the token has one. */
    tokenExpiresAt;
    constructor(token, target, options = {}) {
      this.#token = token;
      this.#target = target;
      this.#fetch = options.fetch ?? ((...args) => fetch(...args));
      this.tokenExpiresAt = options.tokenExpiresAt;
    }
    async readHead() {
      let ref;
      try {
        ref = await this.#call("GET", `/git/ref/heads/${this.#branchPath()}`);
      } catch (error) {
        if (!(error instanceof GitHubError) || error.code !== "repo_not_found") throw error;
        await this.#call("GET", "");
        throw new GitHubError("branch_not_found", `The repo has no branch named "${this.#target.branch}".`);
      }
      const commit = ref.object.sha;
      const { tree } = await this.#call("GET", `/git/commits/${commit}`);
      const listing = await this.#call(
        "GET",
        `/git/trees/${tree.sha}?recursive=1`
      );
      if (listing.truncated) {
        throw new GitHubError("too_large", "The repo has too many files to list in one request, so numbering is not safe.");
      }
      const files = new Map(listing.tree.filter((e) => e.type === "blob").map((e) => [e.path, e.sha]));
      return { commit, tree: tree.sha, files };
    }
    /**
     * Adds one commit on top of `head`. The branch only moves if nothing else
     * has moved it since `head` was read; otherwise this throws `conflict`.
     */
    async commit(head, planned) {
      const tree = await this.#call("POST", "/git/trees", {
        base_tree: head.tree,
        tree: planned.files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content }))
      });
      const commit = await this.#call("POST", "/git/commits", {
        message: planned.message,
        tree: tree.sha,
        parents: [head.commit]
      });
      await this.#call("PATCH", `/git/refs/heads/${this.#branchPath()}`, { sha: commit.sha, force: false });
      return { commit: commit.sha, tree: tree.sha };
    }
    /** Checks read and write access without creating a commit. */
    async testConnection() {
      const repo = await this.#call("GET", "");
      const head = await this.readHead();
      await this.#call("POST", "/git/blobs", { content: "", encoding: "utf-8" });
      return { private: repo.private, files: head.files.size, tokenExpiresAt: this.tokenExpiresAt };
    }
    #branchPath() {
      return this.#target.branch.split("/").map(encodeURIComponent).join("/");
    }
    async #call(method, path, body) {
      const { owner, repo } = this.#target;
      const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${path}`;
      let response;
      try {
        response = await this.#fetch(url, {
          method,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${this.#token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            ...body === void 0 ? {} : { "Content-Type": "application/json" }
          },
          ...body === void 0 ? {} : { body: JSON.stringify(body) },
          cache: "no-store",
          credentials: "omit",
          signal: AbortSignal.timeout(3e4)
        });
      } catch {
        throw new GitHubError("unavailable", "Could not reach GitHub. Check your connection.");
      }
      const expires = response.headers.get("github-authentication-token-expiration");
      if (expires) this.tokenExpiresAt = expires;
      if (response.ok) {
        try {
          return await response.json();
        } catch {
          throw new GitHubError("unavailable", "GitHub sent an answer that could not be read.");
        }
      }
      throw await this.#toError(response);
    }
    async #toError(response) {
      const body = await response.json().catch(() => null);
      const detail = typeof body?.message === "string" ? body.message.slice(0, 200) : "";
      const { status, headers } = response;
      if (status === 401) {
        const expiry = parseExpiry(this.tokenExpiresAt);
        if (expiry !== void 0 && expiry <= Date.now()) {
          return new GitHubError("token_expired", "The GitHub token has expired. Create a new one and save it in Options.");
        }
        return new GitHubError(
          "token_rejected",
          "GitHub rejected the token. It has expired, been revoked, or was copied incorrectly."
        );
      }
      const retryAfter = Number(headers.get("retry-after"));
      const limited = status === 429 || status === 403 && (retryAfter > 0 || headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(detail));
      if (limited) {
        const reset = Number(headers.get("x-ratelimit-reset"));
        const exhausted = headers.get("x-ratelimit-remaining") === "0" && reset > 0;
        const retryAt = retryAfter > 0 ? Date.now() + retryAfter * 1e3 : exhausted ? reset * 1e3 : Date.now() + 6e4;
        return new GitHubError("rate_limited", "GitHub's rate limit was reached. Syncing resumes by itself.", retryAt);
      }
      if (status === 403) {
        return new GitHubError(
          "missing_permission",
          "The token is missing a permission. It needs Contents: Read and write on this repo."
        );
      }
      if (status === 404) return new GitHubError("repo_not_found", REPO_NOT_FOUND);
      if (status === 409 && /empty/i.test(detail)) {
        return new GitHubError("repo_empty", "The repo has no commits yet. Add a README on GitHub first.");
      }
      if (status === 409 || status === 422 && /fast.?forward/i.test(detail)) {
        return new GitHubError("conflict", "The branch changed while writing.");
      }
      if (status >= 500) return new GitHubError("unavailable", `GitHub had a problem (${status}).`);
      return new GitHubError("rejected", `GitHub refused the request (${status})${detail ? `: ${detail}` : "."}`);
    }
  };
  function parseExpiry(value) {
    if (!value) return void 0;
    const iso = value.trim().replace(/^(\S+) (\S+)/, "$1T$2").replace(/ UTC$/, "Z").replace(/ ([+-]\d\d):?(\d\d)$/, "$1:$2");
    const time = Date.parse(iso);
    return Number.isNaN(time) ? void 0 : time;
  }

  // src/core/languages.ts
  var EXTENSIONS = {
    javascript: "js",
    typescript: "ts",
    python: "py",
    java: "java",
    cpp: "cpp",
    c: "c",
    csharp: "cs",
    go: "go",
    rust: "rs",
    kotlin: "kt",
    swift: "swift",
    ruby: "rb",
    php: "php",
    scala: "scala",
    dart: "dart",
    r: "r",
    sql: "sql",
    mysql: "sql",
    postgresql: "sql",
    // LeetCode spellings.
    python3: "py",
    pythondata: "py",
    golang: "go",
    mssql: "sql",
    oraclesql: "sql"
  };
  function extensionFor(language) {
    const key = language.toLowerCase();
    return Object.hasOwn(EXTENSIONS, key) ? EXTENSIONS[key] : "txt";
  }
  var DATABASE = /* @__PURE__ */ new Set(["mysql", "mssql", "oraclesql", "postgresql", "pythondata"]);
  function isDatabaseLanguage(language) {
    return DATABASE.has(language.toLowerCase());
  }

  // src/core/problem-table.json
  var problem_table_default = {
    "132-pattern": "132-pattern",
    "2-keys-keyboard": "2-keys-keyboard",
    "3sum": "three-integer-sum",
    "3sum-smaller": "3sum-smaller",
    "4-keys-keyboard": "4-keys-keyboard",
    "4sum": "4sum",
    "accounts-merge": "accounts-merge",
    "add-binary": "add-binary",
    "add-bold-tag-in-string": "add-bold-tag-in-string",
    "add-to-array-form-of-integer": "add-to-array-form-of-integer",
    "add-two-numbers": "add-two-numbers",
    "add-two-numbers-ii": "add-two-numbers-ii",
    "adding-spaces-to-a-string": "adding-spaces-to-a-string",
    "alien-dictionary": "foreign-dictionary",
    "all-nodes-distance-k-in-binary-tree": "all-nodes-distance-k-in-binary-tree",
    "all-paths-from-source-lead-to-destination": "all-paths-from-source-lead-to-destination",
    "all-possible-full-binary-trees": "all-possible-full-binary-trees",
    "allow-one-function-call": null,
    "alternating-groups-ii": "alternating-groups-ii",
    "amount-of-new-area-painted-each-day": "amount-of-new-area-painted-each-day",
    "amount-of-time-for-binary-tree-to-be-infected": "amount-of-time-for-binary-tree-to-be-infected",
    "analyze-user-website-visit-pattern": "analyze-user-website-visit-pattern",
    "android-unlock-patterns": "android-unlock-patterns",
    "angle-between-hands-of-a-clock": "angle-between-hands-of-a-clock",
    "append-characters-to-string-to-make-subsequence": "append-characters-to-string-to-make-subsequence",
    "apply-operations-to-an-array": "apply-operations-to-an-array",
    "apply-operations-to-maximize-score": "apply-operations-to-maximize-score",
    "apply-substitutions": "apply-substitutions",
    "apply-transform-over-each-element-in-array": null,
    "arithmetic-slices-ii-subsequence": "arithmetic-slices-ii-subsequence",
    "armstrong-number": "armstrong-number",
    "arranging-coins": "arranging-coins",
    "array-of-objects-to-matrix": null,
    "array-prototype-last": null,
    "array-reduce-transformation": null,
    "array-transformation": "array-transformation",
    "array-with-elements-not-equal-to-average-of-neighbors": "array-with-elements-not-equal-to-average-of-neighbors",
    "array-wrapper": null,
    "as-far-from-land-as-possible": "as-far-from-land-as-possible",
    "assign-cookies": "assign-cookies",
    "asteroid-collision": "asteroid-collision",
    "average-height-of-buildings-in-each-segment": "average-height-of-buildings-in-each-segment",
    "average-waiting-time": "average-waiting-time",
    "avoid-flood-in-the-city": "avoid-flood-in-the-city",
    "backspace-string-compare": "backspace-string-compare",
    "bag-of-tokens": "bag-of-tokens",
    "balanced-binary-tree": "balanced-binary-tree",
    "baseball-game": "baseball-game",
    "basic-calculator": "basic-calculator",
    "basic-calculator-ii": "basic-calculator-ii",
    "basic-calculator-iii": "basic-calculator-iii",
    "beautiful-towers-i": "beautiful-towers-i",
    "beautiful-towers-ii": "beautiful-towers-ii",
    "before-and-after-puzzle": "before-and-after-puzzle",
    "best-meeting-point": "best-meeting-point",
    "best-position-for-a-service-centre": "best-position-for-a-service-centre",
    "best-sightseeing-pair": "best-sightseeing-pair",
    "best-team-with-no-conflicts": "best-team-with-no-conflicts",
    "best-time-to-buy-and-sell-stock": "buy-and-sell-crypto",
    "best-time-to-buy-and-sell-stock-ii": "best-time-to-buy-and-sell-stock-ii",
    "best-time-to-buy-and-sell-stock-iii": "best-time-to-buy-and-sell-stock-iii",
    "best-time-to-buy-and-sell-stock-iv": "best-time-to-buy-and-sell-stock-iv",
    "best-time-to-buy-and-sell-stock-using-strategy": "best-time-to-buy-and-sell-stock-using-strategy",
    "best-time-to-buy-and-sell-stock-with-cooldown": "buy-and-sell-crypto-with-cooldown",
    "best-time-to-buy-and-sell-stock-with-transaction-fee": "best-time-to-buy-and-sell-stock-with-transaction-fee",
    "better-compression-of-string": "better-compression-of-string",
    "binary-search": "binary-search",
    "binary-search-tree-iterator": "binary-search-tree-iterator",
    "binary-search-tree-iterator-ii": "binary-search-tree-iterator-ii",
    "binary-searchable-numbers-in-an-unsorted-array": "binary-searchable-numbers-in-an-unsorted-array",
    "binary-subarrays-with-sum": "binary-subarrays-with-sum",
    "binary-tree-cameras": "binary-tree-cameras",
    "binary-tree-inorder-traversal": "binary-tree-inorder-traversal",
    "binary-tree-level-order-traversal": "level-order-traversal-of-binary-tree",
    "binary-tree-longest-consecutive-sequence": "binary-tree-longest-consecutive-sequence",
    "binary-tree-longest-consecutive-sequence-ii": "binary-tree-longest-consecutive-sequence-ii",
    "binary-tree-maximum-path-sum": "binary-tree-maximum-path-sum",
    "binary-tree-postorder-traversal": "binary-tree-postorder-traversal",
    "binary-tree-preorder-traversal": "binary-tree-preorder-traversal",
    "binary-tree-right-side-view": "binary-tree-right-side-view",
    "binary-tree-upside-down": "binary-tree-upside-down",
    "binary-tree-vertical-order-traversal": "binary-tree-vertical-order-traversal",
    "binary-tree-zigzag-level-order-traversal": "binary-tree-zigzag-level-order-traversal",
    "bitwise-and-of-numbers-range": "bitwise-and-of-numbers-range",
    "bitwise-xor-of-all-pairings": "bitwise-xor-of-all-pairings",
    "boats-to-save-people": "boats-to-save-people",
    "bomb-enemy": "bomb-enemy",
    "boundary-of-binary-tree": "boundary-of-binary-tree",
    "brace-expansion": "brace-expansion",
    "brick-wall": "brick-wall",
    "brightest-position-on-street": "brightest-position-on-street",
    "build-a-matrix-with-conditions": "build-a-matrix-with-conditions",
    "buildings-with-an-ocean-view": "buildings-with-an-ocean-view",
    "bulb-switcher": "bulb-switcher",
    "burst-balloons": "burst-balloons",
    "bus-routes": "bus-routes",
    "buy-two-chocolates": "buy-two-chocolates",
    "cache-with-time-limit": null,
    "calculate-money-in-leetcode-bank": "calculate-money-in-leetcode-bank",
    "call-function-with-custom-context": null,
    "campus-bikes": "campus-bikes",
    "campus-bikes-ii": "campus-bikes-ii",
    "can-place-flowers": "can-place-flowers",
    candy: "candy",
    "candy-crush": "candy-crush",
    "capacity-to-ship-packages-within-d-days": "capacity-to-ship-packages-within-d-days",
    "car-fleet": "car-fleet",
    "car-pooling": "car-pooling",
    "champagne-tower": "champagne-tower",
    "cheapest-flights-within-k-stops": "cheapest-flight-path",
    "check-completeness-of-a-binary-tree": "check-completeness-of-a-binary-tree",
    "check-if-a-number-is-majority-element-in-a-sorted-array": "check-if-a-number-is-majority-element-in-a-sorted-array",
    "check-if-a-parentheses-string-can-be-valid": "check-if-a-parentheses-string-can-be-valid",
    "check-if-a-string-contains-all-binary-codes-of-size-k": "check-if-a-string-contains-all-binary-codes-of-size-k",
    "check-if-a-string-is-a-valid-sequence-from-root-to-leaves-path-in-a-binary-tree": "check-if-a-string-is-a-valid-sequence-from-root-to-leaves-path-in-a-binary-tree",
    "check-if-an-array-is-consecutive": "check-if-an-array-is-consecutive",
    "check-if-array-is-sorted-and-rotated": "check-if-array-is-sorted-and-rotated",
    "check-if-array-pairs-are-divisible-by-k": "check-if-array-pairs-are-divisible-by-k",
    "check-if-grid-can-be-cut-into-sections": "check-if-grid-can-be-cut-into-sections",
    "check-if-move-is-legal": "check-if-move-is-legal",
    "check-if-number-is-a-sum-of-powers-of-three": "check-if-number-is-a-sum-of-powers-of-three",
    "check-if-object-instance-of-class": null,
    "check-if-one-string-swap-can-make-strings-equal": "check-if-one-string-swap-can-make-strings-equal",
    "check-if-string-is-decomposable-into-value-equal-substrings": "check-if-string-is-decomposable-into-value-equal-substrings",
    "check-if-there-is-a-valid-partition-for-the-array": "check-if-there-is-a-valid-partition-for-the-array",
    "check-if-two-chessboard-squares-have-the-same-color": "check-if-two-chessboard-squares-have-the-same-color",
    "check-if-two-expression-trees-are-equivalent": "check-if-two-expression-trees-are-equivalent",
    "check-if-two-string-arrays-are-equivalent": "check-if-two-string-arrays-are-equivalent",
    "check-whether-two-strings-are-almost-equivalent": "check-whether-two-strings-are-almost-equivalent",
    "cherry-pickup": "cherry-pickup",
    "cherry-pickup-ii": "cherry-pickup-ii",
    "choose-numbers-from-two-arrays-in-range": "choose-numbers-from-two-arrays-in-range",
    "chunk-array": null,
    "circular-sentence": "circular-sentence",
    "clear-digits": "clear-digits",
    "climbing-stairs": "climbing-stairs",
    "clone-graph": "clone-graph",
    "clone-n-ary-tree": "clone-n-ary-tree",
    "closest-binary-search-tree-value": "closest-binary-search-tree-value",
    "closest-binary-search-tree-value-ii": "closest-binary-search-tree-value-ii",
    "closest-leaf-in-a-binary-tree": "closest-leaf-in-a-binary-tree",
    "closest-node-to-path-in-tree": "closest-node-to-path-in-tree",
    "closest-prime-numbers-in-range": "closest-prime-numbers-in-range",
    "closest-subsequence-sum": "closest-subsequence-sum",
    "coin-change": "coin-change",
    "coin-change-ii": "coin-change-ii",
    "coin-path": "coin-path",
    "combination-sum": "combination-target-sum",
    "combination-sum-ii": "combination-target-sum-ii",
    "combination-sum-iv": "combination-sum-iv",
    combinations: "combinations",
    "compare-version-numbers": "compare-version-numbers",
    "concatenated-words": "concatenated-words",
    "concatenation-of-array": "concatenation-of-array",
    "confusing-number": "confusing-number",
    "confusing-number-ii": "confusing-number-ii",
    "connected-group-sizes": "connected-group-sizes",
    "connecting-cities-with-minimum-cost": "connecting-cities-with-minimum-cost",
    "constrained-subsequence-sum": "constrained-subsequence-sum",
    "construct-binary-tree-from-inorder-and-postorder-traversal": "construct-binary-tree-from-inorder-and-postorder-traversal",
    "construct-binary-tree-from-preorder-and-inorder-traversal": "binary-tree-from-preorder-and-inorder-traversal",
    "construct-binary-tree-from-preorder-and-postorder-traversal": "construct-binary-tree-from-preorder-and-postorder-traversal",
    "construct-binary-tree-from-string": "construct-binary-tree-from-string",
    "construct-k-palindrome-strings": "construct-k-palindrome-strings",
    "construct-quad-tree": "construct-quad-tree",
    "construct-smallest-number-from-di-string": "construct-smallest-number-from-di-string",
    "construct-string-from-binary-tree": "construct-string-from-binary-tree",
    "construct-string-with-repeat-limit": "construct-string-with-repeat-limit",
    "construct-the-lexicographically-largest-valid-sequence": "construct-the-lexicographically-largest-valid-sequence",
    "constructing-two-increasing-arrays": "constructing-two-increasing-arrays",
    "contain-virus": "contain-virus",
    "container-with-most-water": "max-water-container",
    "contains-duplicate": "duplicate-integer",
    "contains-duplicate-ii": "contains-duplicate-ii",
    "contiguous-array": "contiguous-array",
    "continuous-subarray-sum": "continuous-subarray-sum",
    "convert-1d-array-into-2d-array": "convert-1d-array-into-2d-array",
    "convert-an-array-into-a-2d-array-with-conditions": "convert-an-array-into-a-2d-array-with-conditions",
    "convert-binary-search-tree-to-sorted-doubly-linked-list": "convert-binary-search-tree-to-sorted-doubly-linked-list",
    "convert-bst-to-greater-tree": "convert-bst-to-greater-tree",
    "convert-object-to-json-string": null,
    "convert-sorted-array-to-binary-search-tree": "convert-sorted-array-to-binary-search-tree",
    "convert-sorted-list-to-binary-search-tree": "convert-sorted-list-to-binary-search-tree",
    "convex-polygon": "convex-polygon",
    "copy-list-with-random-pointer": "copy-linked-list-with-random-pointer",
    "corporate-flight-bookings": "corporate-flight-bookings",
    "count-all-valid-pickup-and-delivery-options": "count-all-valid-pickup-and-delivery-options",
    "count-and-say": "count-and-say",
    "count-binary-substrings": "count-binary-substrings",
    "count-bowl-subarrays": "count-bowl-subarrays",
    "count-collisions-on-a-road": "count-collisions-on-a-road",
    "count-days-without-meetings": "count-days-without-meetings",
    "count-good-nodes-in-binary-tree": "count-good-nodes-in-binary-tree",
    "count-islands-with-total-value-divisible-by-k": "count-islands-with-total-value-divisible-by-k",
    "count-nodes-equal-to-sum-of-descendants": "count-nodes-equal-to-sum-of-descendants",
    "count-number-of-bad-pairs": "count-number-of-bad-pairs",
    "count-number-of-maximum-bitwise-or-subsets": "count-number-of-maximum-bitwise-or-subsets",
    "count-number-of-nice-subarrays": "count-number-of-nice-subarrays",
    "count-number-of-teams": "count-number-of-teams",
    "count-odd-numbers-in-an-interval-range": "count-odd-numbers-in-an-interval-range",
    "count-of-matches-in-tournament": "count-of-matches-in-tournament",
    "count-of-smaller-numbers-after-self": "count-of-smaller-numbers-after-self",
    "count-of-substrings-containing-every-vowel-and-k-consonants-ii": "count-of-substrings-containing-every-vowel-and-k-consonants-ii",
    "count-pairs-in-two-arrays": "count-pairs-in-two-arrays",
    "count-pairs-of-equal-substrings-with-minimum-difference": "count-pairs-of-equal-substrings-with-minimum-difference",
    "count-positions-on-street-with-required-brightness": "count-positions-on-street-with-required-brightness",
    "count-prefix-and-suffix-pairs-i": "count-prefix-and-suffix-pairs-i",
    "count-prefix-and-suffix-pairs-ii": "count-prefix-and-suffix-pairs-ii",
    "count-primes": "count-primes",
    "count-servers-that-communicate": "count-servers-that-communicate",
    "count-square-submatrices-with-all-ones": "count-square-submatrices-with-all-ones",
    "count-stepping-numbers-in-range": "count-stepping-numbers-in-range",
    "count-strictly-increasing-subarrays": "count-strictly-increasing-subarrays",
    "count-sub-islands": "count-sub-islands",
    "count-subarrays-where-max-element-appears-at-least-k-times": "count-subarrays-where-max-element-appears-at-least-k-times",
    "count-subarrays-with-more-ones-than-zeros": "count-subarrays-with-more-ones-than-zeros",
    "count-substrings-with-only-one-distinct-letter": "count-substrings-with-only-one-distinct-letter",
    "count-the-number-of-complete-components": "count-the-number-of-complete-components",
    "count-the-number-of-consistent-strings": "count-the-number-of-consistent-strings",
    "count-the-number-of-fair-pairs": "count-the-number-of-fair-pairs",
    "count-total-number-of-colored-cells": "count-total-number-of-colored-cells",
    "count-triplets-that-can-form-two-arrays-of-equal-xor": "count-triplets-that-can-form-two-arrays-of-equal-xor",
    "count-triplets-with-even-xor-set-bits-i": "count-triplets-with-even-xor-set-bits-i",
    "count-unguarded-cells-in-the-grid": "count-unguarded-cells-in-the-grid",
    "count-univalue-subtrees": "count-univalue-subtrees",
    "count-vowel-strings-in-ranges": "count-vowel-strings-in-ranges",
    "count-vowels-permutation": "count-vowels-permutation",
    "count-ways-to-build-good-strings": "count-ways-to-build-good-strings",
    "count-ways-to-distribute-candies": "count-ways-to-distribute-candies",
    "count-zero-request-servers": "count-zero-request-servers",
    counter: null,
    "counter-ii": null,
    "counting-bits": "counting-bits",
    "counting-elements": "counting-elements",
    "counting-words-with-a-given-prefix": "counting-words-with-a-given-prefix",
    "course-schedule": "course-schedule",
    "course-schedule-ii": "course-schedule-ii",
    "course-schedule-iv": "course-schedule-iv",
    "cousins-in-binary-tree-ii": "cousins-in-binary-tree-ii",
    "crawler-log-folder": "crawler-log-folder",
    "create-binary-tree-from-descriptions": "create-binary-tree-from-descriptions",
    "create-hello-world-function": null,
    curry: null,
    "custom-sort-string": "custom-sort-string",
    "cutting-ribbons": "cutting-ribbons",
    "daily-temperatures": "daily-temperatures",
    "data-stream-as-disjoint-intervals": "data-stream-as-disjoint-intervals",
    debounce: null,
    "decode-string": "decode-string",
    "decode-ways": "decode-ways",
    "deepest-leaves-sum": "deepest-leaves-sum",
    "defuse-the-bomb": "defuse-the-bomb",
    "degree-of-an-array": "degree-of-an-array",
    "delete-and-earn": "delete-and-earn",
    "delete-leaves-with-a-given-value": "delete-leaves-with-a-given-value",
    "delete-n-nodes-after-m-nodes-of-a-linked-list": "delete-n-nodes-after-m-nodes-of-a-linked-list",
    "delete-node-in-a-bst": "delete-node-in-a-bst",
    "delete-node-in-a-linked-list": "delete-node-in-a-linked-list",
    "delete-nodes-and-return-forest": "delete-nodes-and-return-forest",
    "delete-nodes-from-linked-list-present-in-array": "delete-nodes-from-linked-list-present-in-array",
    "delete-tree-nodes": "delete-tree-nodes",
    "depth-of-bst-given-insertion-order": "depth-of-bst-given-insertion-order",
    "design-a-file-sharing-system": "design-a-file-sharing-system",
    "design-a-food-rating-system": "design-a-food-rating-system",
    "design-a-leaderboard": "design-a-leaderboard",
    "design-a-todo-list": "design-a-todo-list",
    "design-add-and-search-words-data-structure": "design-word-search-data-structure",
    "design-browser-history": "design-browser-history",
    "design-circular-queue": "design-circular-queue",
    "design-compressed-string-iterator": "design-compressed-string-iterator",
    "design-excel-sum-formula": "design-excel-sum-formula",
    "design-file-system": "design-file-system",
    "design-hashmap": "design-hashmap",
    "design-hashset": "design-hashset",
    "design-hit-counter": "design-hit-counter",
    "design-in-memory-file-system": "design-in-memory-file-system",
    "design-linked-list": "design-linked-list",
    "design-log-storage-system": "design-log-storage-system",
    "design-most-recently-used-queue": "design-most-recently-used-queue",
    "design-parking-system": "design-parking-system",
    "design-phone-directory": "design-phone-directory",
    "design-search-autocomplete-system": "design-search-autocomplete-system",
    "design-snake-game": "design-snake-game",
    "design-sql": "design-sql",
    "design-tic-tac-toe": "design-tic-tac-toe",
    "design-twitter": "design-twitter-feed",
    "design-underground-system": "design-underground-system",
    "design-video-sharing-platform": "design-video-sharing-platform",
    "destination-city": "destination-city",
    "detect-squares": "count-squares",
    "detonate-the-maximum-bombs": "detonate-the-maximum-bombs",
    "diameter-of-binary-tree": "binary-tree-diameter",
    "diameter-of-n-ary-tree": "diameter-of-n-ary-tree",
    "diet-plan-performance": "diet-plan-performance",
    "differences-between-two-objects": null,
    "different-ways-to-add-parentheses": "different-ways-to-add-parentheses",
    "digit-count-in-range": "digit-count-in-range",
    "distance-to-a-cycle-in-undirected-graph": "distance-to-a-cycle-in-undirected-graph",
    "distinct-numbers-in-each-subarray": "distinct-numbers-in-each-subarray",
    "distinct-subsequences": "count-subsequences",
    "distinct-subsequences-ii": "distinct-subsequences-ii",
    "distribute-candies-among-children-ii": "distribute-candies-among-children-ii",
    "distribute-coins-in-binary-tree": "distribute-coins-in-binary-tree",
    "distribute-elements-into-two-arrays-ii": "distribute-elements-into-two-arrays-ii",
    "divide-array-in-sets-of-k-consecutive-numbers": "divide-array-in-sets-of-k-consecutive-numbers",
    "divide-array-into-arrays-with-max-difference": "divide-array-into-arrays-with-max-difference",
    "divide-array-into-equal-pairs": "divide-array-into-equal-pairs",
    "divide-array-into-increasing-sequences": "divide-array-into-increasing-sequences",
    "divide-chocolate": "divide-chocolate",
    "divide-intervals-into-minimum-number-of-groups": "divide-intervals-into-minimum-number-of-groups",
    "divide-nodes-into-the-maximum-number-of-groups": "divide-nodes-into-the-maximum-number-of-groups",
    "divide-players-into-teams-of-equal-skill": "divide-players-into-teams-of-equal-skill",
    "domino-and-tromino-tiling": "domino-and-tromino-tiling",
    "dot-product-of-two-sparse-vectors": "dot-product-of-two-sparse-vectors",
    "dota2-senate": "dota2-senate",
    "dungeon-game": "dungeon-game",
    "edit-distance": "edit-distance",
    "elements-in-array-after-removing-and-replacing-elements": "elements-in-array-after-removing-and-replacing-elements",
    "eliminate-maximum-number-of-monsters": "eliminate-maximum-number-of-monsters",
    "employee-free-time": "employee-free-time",
    "encode-and-decode-strings": "string-encode-and-decode",
    "encode-and-decode-tinyurl": "encode-and-decode-tinyurl",
    "encode-n-ary-tree-to-binary-tree": "encode-n-ary-tree-to-binary-tree",
    "encode-number": "encode-number",
    "encode-string-with-shortest-length": "encode-string-with-shortest-length",
    "equal-tree-partition": "equal-tree-partition",
    "evaluate-boolean-binary-tree": "evaluate-boolean-binary-tree",
    "evaluate-division": "evaluate-division",
    "evaluate-reverse-polish-notation": "evaluate-reverse-polish-notation",
    "even-odd-tree": "even-odd-tree",
    "event-emitter": null,
    "excel-sheet-column-title": "excel-sheet-column-title",
    "expression-add-operators": "expression-add-operators",
    "extra-characters-in-a-string": "extra-characters-in-a-string",
    "factor-combinations": "factor-combinations",
    "faulty-sensor": "faulty-sensor",
    "fibonacci-number": "fibonacci-number",
    "filling-bookcase-shelves": "filling-bookcase-shelves",
    "filter-elements-from-array": null,
    "final-array-state-after-k-multiplication-operations-i": "final-array-state-after-k-multiplication-operations-i",
    "final-prices-with-a-special-discount-in-a-shop": "final-prices-with-a-special-discount-in-a-shop",
    "find-all-anagrams-in-a-string": "find-all-anagrams-in-a-string",
    "find-all-duplicates-in-an-array": "find-all-duplicates-in-an-array",
    "find-all-numbers-disappeared-in-an-array": "find-all-numbers-disappeared-in-an-array",
    "find-all-people-with-secret": "find-all-people-with-secret",
    "find-all-possible-recipes-from-given-supplies": "find-all-possible-recipes-from-given-supplies",
    "find-all-the-lonely-nodes": "find-all-the-lonely-nodes",
    "find-anagram-mappings": "find-anagram-mappings",
    "find-bottom-left-tree-value": "find-bottom-left-tree-value",
    "find-building-where-alice-and-bob-can-meet": "find-building-where-alice-and-bob-can-meet",
    "find-champion-ii": "find-champion-ii",
    "find-closest-node-to-given-two-nodes": "find-closest-node-to-given-two-nodes",
    "find-common-characters": "find-common-characters",
    "find-consecutive-integers-from-a-data-stream": "find-consecutive-integers-from-a-data-stream",
    "find-critical-and-pseudo-critical-edges-in-minimum-spanning-tree": "find-critical-and-pseudo-critical-edges-in-minimum-spanning-tree",
    "find-distance-in-a-binary-tree": "find-distance-in-a-binary-tree",
    "find-duplicate-subtrees": "find-duplicate-subtrees",
    "find-eventual-safe-states": "find-eventual-safe-states",
    "find-files-containing-a-word": "find-files-containing-a-word",
    "find-first-and-last-position-of-element-in-sorted-array": "find-first-and-last-position-of-element-in-sorted-array",
    "find-first-palindromic-string-in-the-array": "find-first-palindromic-string-in-the-array",
    "find-if-array-can-be-sorted": "find-if-array-can-be-sorted",
    "find-in-mountain-array": "find-in-mountain-array",
    "find-k-closest-elements": "find-k-closest-elements",
    "find-k-length-substrings-with-no-repeated-characters": "find-k-length-substrings-with-no-repeated-characters",
    "find-k-pairs-with-smallest-sums": "find-k-pairs-with-smallest-sums",
    "find-k-th-smallest-pair-distance": "find-k-th-smallest-pair-distance",
    "find-kth-bit-in-nth-binary-string": "find-kth-bit-in-nth-binary-string",
    "find-largest-value-in-each-tree-row": "find-largest-value-in-each-tree-row",
    "find-leaves-of-binary-tree": "find-leaves-of-binary-tree",
    "find-longest-self-contained-substring": "find-longest-self-contained-substring",
    "find-lucky-integer-in-an-array": "find-lucky-integer-in-an-array",
    "find-median-from-data-stream": "find-median-in-a-data-stream",
    "find-minimum-diameter-after-merging-two-trees": "find-minimum-diameter-after-merging-two-trees",
    "find-minimum-in-rotated-sorted-array": "find-minimum-in-rotated-sorted-array",
    "find-missing-and-repeated-values": "find-missing-and-repeated-values",
    "find-missing-observations": "find-missing-observations",
    "find-nearest-right-node-in-binary-tree": "find-nearest-right-node-in-binary-tree",
    "find-peak-element": "find-peak-element",
    "find-permutation": "find-permutation",
    "find-pivot-index": "find-pivot-index",
    "find-polygon-with-the-largest-perimeter": "find-polygon-with-the-largest-perimeter",
    "find-root-of-n-ary-tree": "find-root-of-n-ary-tree",
    "find-smallest-common-element-in-all-rows": "find-smallest-common-element-in-all-rows",
    "find-the-celebrity": "find-the-celebrity",
    "find-the-city-with-the-smallest-number-of-neighbors-at-a-threshold-distance": "find-the-city-with-the-smallest-number-of-neighbors-at-a-threshold-distance",
    "find-the-derangement-of-an-array": "find-the-derangement-of-an-array",
    "find-the-difference": "find-the-difference",
    "find-the-difference-of-two-arrays": "find-the-difference-of-two-arrays",
    "find-the-duplicate-number": "find-duplicate-integer",
    "find-the-index-of-the-first-occurrence-in-a-string": "find-the-index-of-the-first-occurrence-in-a-string",
    "find-the-index-of-the-large-integer": "find-the-index-of-the-large-integer",
    "find-the-kth-largest-integer-in-the-array": "find-the-kth-largest-integer-in-the-array",
    "find-the-kth-smallest-sum-of-a-matrix-with-sorted-rows": "find-the-kth-smallest-sum-of-a-matrix-with-sorted-rows",
    "find-the-length-of-the-longest-common-prefix": "find-the-length-of-the-longest-common-prefix",
    "find-the-longest-equal-subarray": "find-the-longest-equal-subarray",
    "find-the-longest-substring-containing-vowels-in-even-counts": "find-the-longest-substring-containing-vowels-in-even-counts",
    "find-the-longest-valid-obstacle-course-at-each-position": "find-the-longest-valid-obstacle-course-at-each-position",
    "find-the-maximum-sum-of-node-values": "find-the-maximum-sum-of-node-values",
    "find-the-minimum-and-maximum-number-of-nodes-between-critical-points": "find-the-minimum-and-maximum-number-of-nodes-between-critical-points",
    "find-the-power-of-k-size-subarrays-i": "find-the-power-of-k-size-subarrays-i",
    "find-the-punishment-number-of-an-integer": "find-the-punishment-number-of-an-integer",
    "find-the-safest-path-in-a-grid": "find-the-safest-path-in-a-grid",
    "find-the-town-judge": "find-the-town-judge",
    "find-the-winner-of-the-circular-game": "find-the-winner-of-the-circular-game",
    "find-unique-binary-string": "find-unique-binary-string",
    "find-valid-matrix-given-row-and-column-sums": "find-valid-matrix-given-row-and-column-sums",
    "find-words-that-can-be-formed-by-characters": "find-words-that-can-be-formed-by-characters",
    "finding-the-number-of-visible-mountains": "finding-the-number-of-visible-mountains",
    "first-bad-version": "first-bad-version",
    "first-letter-to-appear-twice": "first-letter-to-appear-twice",
    "first-missing-positive": "first-missing-positive",
    "first-unique-character-in-a-string": "first-unique-character-in-a-string",
    "first-unique-number": "first-unique-number",
    "fixed-point": "fixed-point",
    "flatten-2d-vector": "flatten-2d-vector",
    "flatten-a-multilevel-doubly-linked-list": "flatten-a-multilevel-doubly-linked-list",
    "flatten-binary-tree-to-linked-list": "flatten-binary-tree-to-linked-list",
    "flatten-deeply-nested-array": null,
    "flatten-nested-list-iterator": "flatten-nested-list-iterator",
    "flip-columns-for-maximum-number-of-equal-rows": "flip-columns-for-maximum-number-of-equal-rows",
    "flip-equivalent-binary-trees": "flip-equivalent-binary-trees",
    "flip-game": "flip-game",
    "flip-game-ii": "flip-game-ii",
    "flip-string-to-monotone-increasing": "flip-string-to-monotone-increasing",
    "flood-fill": "flood-fill",
    "fraction-to-recurring-decimal": "fraction-to-recurring-decimal",
    "freedom-trail": "freedom-trail",
    "frequency-of-the-most-frequent-element": "frequency-of-the-most-frequent-element",
    "friends-of-appropriate-ages": "friends-of-appropriate-ages",
    "fruit-into-baskets": "fruit-into-baskets",
    "function-composition": null,
    "furthest-building-you-can-reach": "furthest-building-you-can-reach",
    "game-of-nim": "game-of-nim",
    "gas-station": "gas-station",
    "generalized-abbreviation": "generalized-abbreviation",
    "generate-fibonacci-sequence": null,
    "generate-parentheses": "generate-parentheses",
    "get-equal-substrings-within-budget": "get-equal-substrings-within-budget",
    "graph-valid-tree": "valid-tree",
    "gray-code": "gray-code",
    "greatest-common-divisor-of-strings": "greatest-common-divisor-of-strings",
    "greatest-common-divisor-traversal": "greatest-common-divisor-traversal",
    "grid-game": "grid-game",
    "group-anagrams": "anagram-groups",
    "group-by": null,
    "group-shifted-strings": "group-shifted-strings",
    "grumpy-bookstore-owner": "grumpy-bookstore-owner",
    "guess-number-higher-or-lower": "guess-number-higher-or-lower",
    "guess-the-majority-in-a-hidden-array": "guess-the-majority-in-a-hidden-array",
    "h-index-ii": "h-index-ii",
    "hand-of-straights": "hand-of-straights",
    "handshakes-that-dont-cross": "handshakes-that-dont-cross",
    "happy-number": "non-cyclical-number",
    "height-checker": "height-checker",
    hexspeak: "hexspeak",
    "high-five": "high-five",
    "house-robber": "house-robber",
    "house-robber-ii": "house-robber-ii",
    "house-robber-iii": "house-robber-iii",
    "house-robber-iv": "house-robber-iv",
    "how-many-apples-can-you-put-into-the-basket": "how-many-apples-can-you-put-into-the-basket",
    "image-smoother": "image-smoother",
    "implement-queue-using-stacks": "implement-queue-using-stacks",
    "implement-stack-using-queues": "implement-stack-using-queues",
    "implement-trie-prefix-tree": "implement-prefix-tree",
    "index-pairs-of-a-string": "index-pairs-of-a-string",
    "inorder-successor-in-bst": "inorder-successor-in-bst",
    "inorder-successor-in-bst-ii": "inorder-successor-in-bst-ii",
    "insert-delete-getrandom-o1": "insert-delete-getrandom-o1",
    "insert-delete-getrandom-o1-duplicates-allowed": "insert-delete-getrandom-o1-duplicates-allowed",
    "insert-greatest-common-divisors-in-linked-list": "insert-greatest-common-divisors-in-linked-list",
    "insert-interval": "insert-new-interval",
    "insert-into-a-binary-search-tree": "insert-into-a-binary-search-tree",
    "insert-into-a-sorted-circular-linked-list": "insert-into-a-sorted-circular-linked-list",
    "insertion-sort-list": "insertion-sort-list",
    "integer-break": "integer-break",
    "integer-to-english-words": "integer-to-english-words",
    "integer-to-roman": "integer-to-roman",
    "integers-with-multiple-sum-of-two-cubes": "integers-with-multiple-sum-of-two-cubes",
    "interleaving-string": "interleaving-string",
    "intersection-of-three-sorted-arrays": "intersection-of-three-sorted-arrays",
    "intersection-of-two-arrays": "intersection-of-two-arrays",
    "intersection-of-two-linked-lists": "intersection-of-two-linked-lists",
    "interval-list-intersections": "interval-list-intersections",
    "invert-binary-tree": "invert-a-binary-tree",
    "ip-to-cidr": "ip-to-cidr",
    ipo: "ipo",
    "is-graph-bipartite": "is-graph-bipartite",
    "is-subsequence": "is-subsequence",
    "island-perimeter": "island-perimeter",
    "isomorphic-strings": "isomorphic-strings",
    "json-deep-equal": null,
    "jump-game": "jump-game",
    "jump-game-ii": "jump-game-ii",
    "jump-game-iv": "jump-game-iv",
    "jump-game-v": "jump-game-v",
    "jump-game-vi": "jump-game-vi",
    "jump-game-vii": "jump-game-vii",
    "k-closest-points-to-origin": "k-closest-points-to-origin",
    "k-empty-slots": "k-empty-slots",
    "k-inverse-pairs-array": "k-inverse-pairs-array",
    "k-th-smallest-in-lexicographical-order": "k-th-smallest-in-lexicographical-order",
    "k-th-smallest-prime-fraction": "k-th-smallest-prime-fraction",
    "k-th-symbol-in-grammar": "k-th-symbol-in-grammar",
    "kill-process": "kill-process",
    "knight-dialer": "knight-dialer",
    "knight-probability-in-chessboard": "knight-probability-in-chessboard",
    "koko-eating-bananas": "eating-bananas",
    "kth-distinct-string-in-an-array": "kth-distinct-string-in-an-array",
    "kth-largest-element-in-a-stream": "kth-largest-integer-in-a-stream",
    "kth-largest-element-in-an-array": "kth-largest-element-in-an-array",
    "kth-largest-sum-in-a-binary-tree": "kth-largest-sum-in-a-binary-tree",
    "kth-smallest-element-in-a-bst": "kth-smallest-integer-in-bst",
    "kth-smallest-element-in-a-sorted-matrix": "kth-smallest-element-in-a-sorted-matrix",
    "kth-smallest-product-of-two-sorted-arrays": "kth-smallest-product-of-two-sorted-arrays",
    "kth-smallest-subarray-sum": "kth-smallest-subarray-sum",
    "largest-3-same-digit-number-in-string": "largest-3-same-digit-number-in-string",
    "largest-bst-subtree": "largest-bst-subtree",
    "largest-color-value-in-a-directed-graph": "largest-color-value-in-a-directed-graph",
    "largest-combination-with-bitwise-and-greater-than-zero": "largest-combination-with-bitwise-and-greater-than-zero",
    "largest-divisible-subset": "largest-divisible-subset",
    "largest-local-values-in-a-matrix": "largest-local-values-in-a-matrix",
    "largest-magic-square": "largest-magic-square",
    "largest-number": "largest-number",
    "largest-odd-number-in-string": "largest-odd-number-in-string",
    "largest-rectangle-in-histogram": "largest-rectangle-in-histogram",
    "largest-subarray-length-k": "largest-subarray-length-k",
    "largest-submatrix-with-rearrangements": "largest-submatrix-with-rearrangements",
    "largest-substring-between-two-equal-characters": "largest-substring-between-two-equal-characters",
    "largest-unique-number": "largest-unique-number",
    "last-day-where-you-can-still-cross": "last-day-where-you-can-still-cross",
    "last-stone-weight": "last-stone-weight",
    "last-stone-weight-ii": "last-stone-weight-ii",
    "leaf-similar-trees": "leaf-similar-trees",
    "least-number-of-unique-integers-after-k-removals": "least-number-of-unique-integers-after-k-removals",
    "leftmost-column-with-at-least-a-one": "leftmost-column-with-at-least-a-one",
    "lemonade-change": "lemonade-change",
    "length-of-last-word": "length-of-last-word",
    "length-of-longest-fibonacci-subsequence": "length-of-longest-fibonacci-subsequence",
    "length-of-longest-subarray-with-at-most-k-frequency": "length-of-longest-subarray-with-at-most-k-frequency",
    "letter-combinations-of-a-phone-number": "combinations-of-a-phone-number",
    "letter-tile-possibilities": "letter-tile-possibilities",
    "lexicographical-numbers": "lexicographical-numbers",
    "lexicographically-smallest-generated-string": "lexicographically-smallest-generated-string",
    "lexicographically-smallest-string-after-reverse-ii": "lexicographically-smallest-string-after-reverse-ii",
    "lfu-cache": "lfu-cache",
    "line-reflection": "line-reflection",
    "linked-list-cycle": "linked-list-cycle-detection",
    "linked-list-cycle-ii": "linked-list-cycle-ii",
    "linked-list-in-binary-tree": "linked-list-in-binary-tree",
    "logger-rate-limiter": "logger-rate-limiter",
    "lonely-pixel-i": "lonely-pixel-i",
    "lonely-pixel-ii": "lonely-pixel-ii",
    "longest-common-prefix": "longest-common-prefix",
    "longest-common-subsequence": "longest-common-subsequence",
    "longest-common-subsequence-between-sorted-arrays": "longest-common-subsequence-between-sorted-arrays",
    "longest-consecutive-sequence": "longest-consecutive-sequence",
    "longest-continuous-subarray-with-absolute-diff-less-than-or-equal-to-limit": "longest-continuous-subarray-with-absolute-diff-less-than-or-equal-to-limit",
    "longest-happy-string": "longest-happy-string",
    "longest-ideal-subsequence": "longest-ideal-subsequence",
    "longest-increasing-path-in-a-matrix": "longest-increasing-path-in-matrix",
    "longest-increasing-subsequence": "longest-increasing-subsequence",
    "longest-line-of-consecutive-one-in-matrix": "longest-line-of-consecutive-one-in-matrix",
    "longest-mountain-in-array": "longest-mountain-in-array",
    "longest-nice-subarray": "longest-nice-subarray",
    "longest-palindrome": "longest-palindrome",
    "longest-palindromic-subsequence": "longest-palindromic-subsequence",
    "longest-palindromic-subsequence-ii": "longest-palindromic-subsequence-ii",
    "longest-palindromic-substring": "longest-palindromic-substring",
    "longest-path-with-different-adjacent-characters": "longest-path-with-different-adjacent-characters",
    "longest-repeating-character-replacement": "longest-repeating-substring-with-replacement",
    "longest-repeating-substring": "longest-repeating-substring",
    "longest-strictly-increasing-or-strictly-decreasing-subarray": "longest-strictly-increasing-or-strictly-decreasing-subarray",
    "longest-string-chain": "longest-string-chain",
    "longest-subarray-with-maximum-bitwise-and": "longest-subarray-with-maximum-bitwise-and",
    "longest-substring-with-at-most-k-distinct-characters": "longest-substring-with-at-most-k-distinct-characters",
    "longest-substring-with-at-most-two-distinct-characters": "longest-substring-with-at-most-two-distinct-characters",
    "longest-substring-without-repeating-characters": "longest-substring-without-duplicates",
    "longest-turbulent-subarray": "longest-turbulent-subarray",
    "longest-word-with-all-prefixes": "longest-word-with-all-prefixes",
    "lowest-common-ancestor-of-a-binary-search-tree": "lowest-common-ancestor-in-binary-search-tree",
    "lowest-common-ancestor-of-a-binary-tree": "lowest-common-ancestor-of-a-binary-tree",
    "lowest-common-ancestor-of-a-binary-tree-ii": "lowest-common-ancestor-of-a-binary-tree-ii",
    "lowest-common-ancestor-of-a-binary-tree-iii": "lowest-common-ancestor-of-a-binary-tree-iii",
    "lowest-common-ancestor-of-a-binary-tree-iv": "lowest-common-ancestor-of-a-binary-tree-iv",
    "lru-cache": "lru-cache",
    "lucky-numbers-in-a-matrix": "lucky-numbers-in-a-matrix",
    "magic-squares-in-grid": "magic-squares-in-grid",
    "majority-element": "majority-element",
    "majority-element-ii": "majority-element-ii",
    "make-a-positive-array": "make-a-positive-array",
    "make-array-non-decreasing-or-non-increasing": "make-array-non-decreasing-or-non-increasing",
    "make-lexicographically-smallest-array-by-swapping-elements": "make-lexicographically-smallest-array-by-swapping-elements",
    "make-sum-divisible-by-p": "make-sum-divisible-by-p",
    "make-the-string-great": "make-the-string-great",
    "make-two-arrays-equal-by-reversing-subarrays": "make-two-arrays-equal-by-reversing-subarrays",
    "making-a-large-island": "making-a-large-island",
    "match-alphanumerical-pattern-in-matrix-i": "match-alphanumerical-pattern-in-matrix-i",
    "matchsticks-to-square": "matchsticks-to-square",
    "matrix-diagonal-sum": "matrix-diagonal-sum",
    "max-area-of-island": "max-area-of-island",
    "max-chunks-to-make-sorted": "max-chunks-to-make-sorted",
    "max-chunks-to-make-sorted-ii": "max-chunks-to-make-sorted-ii",
    "max-consecutive-ones": "max-consecutive-ones",
    "max-consecutive-ones-ii": "max-consecutive-ones-ii",
    "max-consecutive-ones-iii": "max-consecutive-ones-iii",
    "max-points-on-a-line": "max-points-on-a-line",
    "max-stack": "max-stack",
    "maximal-rectangle": "maximal-rectangle",
    "maximal-score-after-applying-k-operations": "maximal-score-after-applying-k-operations",
    "maximal-square": "maximal-square",
    "maximize-amount-after-two-days-of-conversions": "maximize-amount-after-two-days-of-conversions",
    "maximize-score-after-n-operations": "maximize-score-after-n-operations",
    "maximize-the-beauty-of-the-garden": "maximize-the-beauty-of-the-garden",
    "maximize-the-total-height-of-unique-towers": "maximize-the-total-height-of-unique-towers",
    "maximize-ysum-by-picking-a-triplet-of-distinct-xvalues": "maximize-ysum-by-picking-a-triplet-of-distinct-xvalues",
    "maximum-69-number": "maximum-69-number",
    "maximum-absolute-sum-of-any-subarray": "maximum-absolute-sum-of-any-subarray",
    "maximum-alternating-subarray-sum": "maximum-alternating-subarray-sum",
    "maximum-alternating-subsequence-sum": "maximum-alternating-subsequence-sum",
    "maximum-ascending-subarray-sum": "maximum-ascending-subarray-sum",
    "maximum-average-subarray-ii": "maximum-average-subarray-ii",
    "maximum-average-subtree": "maximum-average-subtree",
    "maximum-balanced-shipments": "maximum-balanced-shipments",
    "maximum-beauty-of-an-array-after-applying-operation": "maximum-beauty-of-an-array-after-applying-operation",
    "maximum-binary-tree-ii": "maximum-binary-tree-ii",
    "maximum-candies-allocated-to-k-children": "maximum-candies-allocated-to-k-children",
    "maximum-coins-from-k-consecutive-bags": "maximum-coins-from-k-consecutive-bags",
    "maximum-coins-heroes-can-collect": "maximum-coins-heroes-can-collect",
    "maximum-cost-of-trip-with-k-highways": "maximum-cost-of-trip-with-k-highways",
    "maximum-depth-of-binary-tree": "depth-of-binary-tree",
    "maximum-difference-between-even-and-odd-frequency-i": "maximum-difference-between-even-and-odd-frequency-i",
    "maximum-distance-in-arrays": "maximum-distance-in-arrays",
    "maximum-element-after-decreasing-and-rearranging": "maximum-element-after-decreasing-and-rearranging",
    "maximum-employees-to-be-invited-to-a-meeting": "maximum-employees-to-be-invited-to-a-meeting",
    "maximum-erasure-value": "maximum-erasure-value",
    "maximum-frequency-after-subarray-operation": "maximum-frequency-after-subarray-operation",
    "maximum-frequency-score-of-a-subarray": "maximum-frequency-score-of-a-subarray",
    "maximum-frequency-stack": "maximum-frequency-stack",
    "maximum-gap": "maximum-gap",
    "maximum-good-subarray-sum": "maximum-good-subarray-sum",
    "maximum-length-of-a-concatenated-string-with-unique-characters": "maximum-length-of-a-concatenated-string-with-unique-characters",
    "maximum-length-of-pair-chain": "maximum-length-of-pair-chain",
    "maximum-matrix-sum": "maximum-matrix-sum",
    "maximum-nesting-depth-of-the-parentheses": "maximum-nesting-depth-of-the-parentheses",
    "maximum-number-of-accepted-invitations": "maximum-number-of-accepted-invitations",
    "maximum-number-of-balloons": "maximum-number-of-balloons",
    "maximum-number-of-events-that-can-be-attended": "maximum-number-of-events-that-can-be-attended",
    "maximum-number-of-fish-in-a-grid": "maximum-number-of-fish-in-a-grid",
    "maximum-number-of-intersections-on-the-chart": "maximum-number-of-intersections-on-the-chart",
    "maximum-number-of-k-divisible-components": "maximum-number-of-k-divisible-components",
    "maximum-number-of-non-overlapping-palindrome-substrings": "maximum-number-of-non-overlapping-palindrome-substrings",
    "maximum-number-of-ones": "maximum-number-of-ones",
    "maximum-number-of-people-that-can-be-caught-in-tag": "maximum-number-of-people-that-can-be-caught-in-tag",
    "maximum-number-of-points-from-grid-queries": "maximum-number-of-points-from-grid-queries",
    "maximum-number-of-points-with-cost": "maximum-number-of-points-with-cost",
    "maximum-number-of-removable-characters": "maximum-number-of-removable-characters",
    "maximum-number-of-vowels-in-a-substring-of-given-length": "maximum-number-of-vowels-in-a-substring-of-given-length",
    "maximum-odd-binary-number": "maximum-odd-binary-number",
    "maximum-of-minimum-values-in-all-subarrays": "maximum-of-minimum-values-in-all-subarrays",
    "maximum-performance-of-a-team": "maximum-performance-of-a-team",
    "maximum-points-you-can-obtain-from-cards": "maximum-points-you-can-obtain-from-cards",
    "maximum-population-year": "maximum-population-year",
    "maximum-product-difference-between-two-pairs": "maximum-product-difference-between-two-pairs",
    "maximum-product-of-the-length-of-two-palindromic-subsequences": "maximum-product-of-the-length-of-two-palindromic-subsequences",
    "maximum-product-of-three-numbers": "maximum-product-of-three-numbers",
    "maximum-product-subarray": "maximum-product-subarray",
    "maximum-profit-from-trading-stocks": "maximum-profit-from-trading-stocks",
    "maximum-profit-in-job-scheduling": "maximum-profit-in-job-scheduling",
    "maximum-score-after-splitting-a-string": "maximum-score-after-splitting-a-string",
    "maximum-score-from-removing-substrings": "maximum-score-from-removing-substrings",
    "maximum-score-of-a-good-subarray": "maximum-score-of-a-good-subarray",
    "maximum-score-words-formed-by-letters": "maximum-score-words-formed-by-letters",
    "maximum-size-subarray-sum-equals-k": "maximum-size-subarray-sum-equals-k",
    "maximum-subarray": "maximum-subarray",
    "maximum-subarray-min-product": "maximum-subarray-min-product",
    "maximum-subarray-sum-after-one-operation": "maximum-subarray-sum-after-one-operation",
    "maximum-subarray-sum-with-one-deletion": "maximum-subarray-sum-with-one-deletion",
    "maximum-subgraph-score-in-a-tree": "maximum-subgraph-score-in-a-tree",
    "maximum-subsequence-score": "maximum-subsequence-score",
    "maximum-sum-bst-in-binary-tree": "maximum-sum-bst-in-binary-tree",
    "maximum-sum-circular-subarray": "maximum-sum-circular-subarray",
    "maximum-sum-of-3-non-overlapping-subarrays": "maximum-sum-of-3-non-overlapping-subarrays",
    "maximum-sum-of-distinct-subarrays-with-length-k": "maximum-sum-of-distinct-subarrays-with-length-k",
    "maximum-sum-score-of-array": "maximum-sum-score-of-array",
    "maximum-swap": "maximum-swap",
    "maximum-total-importance-of-roads": "maximum-total-importance-of-roads",
    "maximum-transactions-without-negative-balance": "maximum-transactions-without-negative-balance",
    "maximum-twin-sum-of-a-linked-list": "maximum-twin-sum-of-a-linked-list",
    "maximum-vacation-days": "maximum-vacation-days",
    "maximum-value-of-k-coins-from-piles": "maximum-value-of-k-coins-from-piles",
    "maximum-width-of-binary-tree": "maximum-width-of-binary-tree",
    "maximum-width-ramp": "maximum-width-ramp",
    "maximum-xor-for-each-query": "maximum-xor-for-each-query",
    "maximum-xor-of-two-numbers-in-an-array": "maximum-xor-of-two-numbers-in-an-array",
    "maximum-xor-product": "maximum-xor-product",
    "median-of-two-sorted-arrays": "median-of-two-sorted-arrays",
    "meeting-rooms": "meeting-schedule",
    "meeting-rooms-ii": "meeting-schedule-ii",
    "meeting-rooms-iii": "meeting-rooms-iii",
    "meeting-scheduler": "meeting-scheduler",
    memoize: null,
    "merge-in-between-linked-lists": "merge-in-between-linked-lists",
    "merge-intervals": "merge-intervals",
    "merge-k-sorted-lists": "merge-k-sorted-linked-lists",
    "merge-nodes-in-between-zeros": "merge-nodes-in-between-zeros",
    "merge-sorted-array": "merge-sorted-array",
    "merge-strings-alternately": "merge-strings-alternately",
    "merge-triplets-to-form-target-triplet": "merge-triplets-to-form-target",
    "merge-two-2d-arrays-by-summing-values": "merge-two-2d-arrays-by-summing-values",
    "merge-two-binary-trees": "merge-two-binary-trees",
    "merge-two-sorted-lists": "merge-two-sorted-linked-lists",
    "middle-of-the-linked-list": "middle-of-the-linked-list",
    "min-cost-climbing-stairs": "min-cost-climbing-stairs",
    "min-cost-to-connect-all-points": "min-cost-to-connect-points",
    "min-stack": "minimum-stack",
    "minimize-deviation-in-array": "minimize-deviation-in-array",
    "minimize-max-distance-to-gas-station": "minimize-max-distance-to-gas-station",
    "minimize-maximum-of-array": "minimize-maximum-of-array",
    "minimize-product-sum-of-two-arrays": "minimize-product-sum-of-two-arrays",
    "minimize-rounding-error-to-meet-target": "minimize-rounding-error-to-meet-target",
    "minimize-the-maximum-difference-of-pairs": "minimize-the-maximum-difference-of-pairs",
    "minimize-xor": "minimize-xor",
    "minimized-maximum-of-products-distributed-to-any-store": "minimized-maximum-of-products-distributed-to-any-store",
    "minimum-absolute-difference": "minimum-absolute-difference",
    "minimum-absolute-difference-in-bst": "minimum-absolute-difference-in-bst",
    "minimum-add-to-make-parentheses-valid": "minimum-add-to-make-parentheses-valid",
    "minimum-area-rectangle-ii": "minimum-area-rectangle-ii",
    "minimum-array-end": "minimum-array-end",
    "minimum-bit-flips-to-convert-number": "minimum-bit-flips-to-convert-number",
    "minimum-changes-to-make-alternating-binary-string": "minimum-changes-to-make-alternating-binary-string",
    "minimum-cost-for-tickets": "minimum-cost-for-tickets",
    "minimum-cost-to-connect-sticks": "minimum-cost-to-connect-sticks",
    "minimum-cost-to-connect-two-groups-of-points": "minimum-cost-to-connect-two-groups-of-points",
    "minimum-cost-to-convert-string-i": "minimum-cost-to-convert-string-i",
    "minimum-cost-to-cut-a-stick": "minimum-cost-to-cut-a-stick",
    "minimum-cost-to-hire-k-workers": "minimum-cost-to-hire-k-workers",
    "minimum-cost-to-make-at-least-one-valid-path-in-a-grid": "minimum-cost-to-make-at-least-one-valid-path-in-a-grid",
    "minimum-cost-to-reach-city-with-discounts": "minimum-cost-to-reach-city-with-discounts",
    "minimum-cost-to-separate-sentence-into-rows": "minimum-cost-to-separate-sentence-into-rows",
    "minimum-cost-walk-in-weighted-graph": "minimum-cost-walk-in-weighted-graph",
    "minimum-deletions-to-make-character-frequencies-unique": "minimum-deletions-to-make-character-frequencies-unique",
    "minimum-deletions-to-make-string-balanced": "minimum-deletions-to-make-string-balanced",
    "minimum-difference-between-highest-and-lowest-of-k-scores": "minimum-difference-between-highest-and-lowest-of-k-scores",
    "minimum-difference-between-largest-and-smallest-value-in-three-moves": "minimum-difference-between-largest-and-smallest-value-in-three-moves",
    "minimum-difficulty-of-a-job-schedule": "minimum-difficulty-of-a-job-schedule",
    "minimum-distance-between-bst-nodes": "minimum-distance-between-bst-nodes",
    "minimum-factorization": "minimum-factorization",
    "minimum-falling-path-sum": "minimum-falling-path-sum",
    "minimum-falling-path-sum-ii": "minimum-falling-path-sum-ii",
    "minimum-fuel-cost-to-report-to-the-capital": "minimum-fuel-cost-to-report-to-the-capital",
    "minimum-genetic-mutation": "minimum-genetic-mutation",
    "minimum-health-to-beat-game": "minimum-health-to-beat-game",
    "minimum-height-trees": "minimum-height-trees",
    "minimum-increment-to-make-array-unique": "minimum-increment-to-make-array-unique",
    "minimum-index-of-a-valid-split": "minimum-index-of-a-valid-split",
    "minimum-insertion-steps-to-make-a-string-palindrome": "minimum-insertion-steps-to-make-a-string-palindrome",
    "minimum-interval-to-include-each-query": "minimum-interval-including-query",
    "minimum-jumps-to-reach-home": "minimum-jumps-to-reach-home",
    "minimum-knight-moves": "minimum-knight-moves",
    "minimum-length-of-string-after-deleting-similar-ends": "minimum-length-of-string-after-deleting-similar-ends",
    "minimum-length-of-string-after-operations": "minimum-length-of-string-after-operations",
    "minimum-limit-of-balls-in-a-bag": "minimum-limit-of-balls-in-a-bag",
    "minimum-moves-to-equal-array-elements-ii": "minimum-moves-to-equal-array-elements-ii",
    "minimum-moves-to-spread-stones-over-grid": "minimum-moves-to-spread-stones-over-grid",
    "minimum-number-of-arrows-to-burst-balloons": "minimum-number-of-arrows-to-burst-balloons",
    "minimum-number-of-changes-to-make-binary-string-beautiful": "minimum-number-of-changes-to-make-binary-string-beautiful",
    "minimum-number-of-days-to-disconnect-island": "minimum-number-of-days-to-disconnect-island",
    "minimum-number-of-days-to-eat-n-oranges": "minimum-number-of-days-to-eat-n-oranges",
    "minimum-number-of-days-to-make-m-bouquets": "minimum-number-of-days-to-make-m-bouquets",
    "minimum-number-of-flips-to-make-the-binary-string-alternating": "minimum-number-of-flips-to-make-the-binary-string-alternating",
    "minimum-number-of-frogs-croaking": "minimum-number-of-frogs-croaking",
    "minimum-number-of-increments-on-subarrays-to-form-a-target-array": "minimum-number-of-increments-on-subarrays-to-form-a-target-array",
    "minimum-number-of-k-consecutive-bit-flips": "minimum-number-of-k-consecutive-bit-flips",
    "minimum-number-of-keypresses": "minimum-number-of-keypresses",
    "minimum-number-of-lines-to-cover-points": "minimum-number-of-lines-to-cover-points",
    "minimum-number-of-moves-to-seat-everyone": "minimum-number-of-moves-to-seat-everyone",
    "minimum-number-of-operations-to-make-array-continuous": "minimum-number-of-operations-to-make-array-continuous",
    "minimum-number-of-operations-to-make-array-empty": "minimum-number-of-operations-to-make-array-empty",
    "minimum-number-of-operations-to-move-all-balls-to-each-box": "minimum-number-of-operations-to-move-all-balls-to-each-box",
    "minimum-number-of-operations-to-sort-a-binary-tree-by-level": "minimum-number-of-operations-to-sort-a-binary-tree-by-level",
    "minimum-number-of-pushes-to-type-word-ii": "minimum-number-of-pushes-to-type-word-ii",
    "minimum-number-of-removals-to-make-mountain-array": "minimum-number-of-removals-to-make-mountain-array",
    "minimum-number-of-swaps-to-make-the-string-balanced": "minimum-number-of-swaps-to-make-the-string-balanced",
    "minimum-number-of-taps-to-open-to-water-a-garden": "minimum-number-of-taps-to-open-to-water-a-garden",
    "minimum-number-of-vertices-to-reach-all-nodes": "minimum-number-of-vertices-to-reach-all-nodes",
    "minimum-obstacle-removal-to-reach-corner": "minimum-obstacle-removal-to-reach-corner",
    "minimum-one-bit-operations-to-make-integers-zero": "minimum-one-bit-operations-to-make-integers-zero",
    "minimum-operations-to-make-a-uni-value-grid": "minimum-operations-to-make-a-uni-value-grid",
    "minimum-operations-to-make-binary-array-elements-equal-to-one-i": "minimum-operations-to-make-binary-array-elements-equal-to-one-i",
    "minimum-operations-to-reduce-x-to-zero": "minimum-operations-to-reduce-x-to-zero",
    "minimum-operations-to-remove-adjacent-ones-in-matrix": "minimum-operations-to-remove-adjacent-ones-in-matrix",
    "minimum-path-sum": "minimum-path-sum",
    "minimum-penalty-for-a-shop": "minimum-penalty-for-a-shop",
    "minimum-piano-hand-moves": "minimum-piano-hand-moves",
    "minimum-recolors-to-get-k-consecutive-black-blocks": "minimum-recolors-to-get-k-consecutive-black-blocks",
    "minimum-remove-to-make-valid-parentheses": "minimum-remove-to-make-valid-parentheses",
    "minimum-replacements-to-sort-the-array": "minimum-replacements-to-sort-the-array",
    "minimum-rounds-to-complete-all-tasks": "minimum-rounds-to-complete-all-tasks",
    "minimum-score-of-a-path-between-two-cities": "minimum-score-of-a-path-between-two-cities",
    "minimum-size-subarray-sum": "minimum-size-subarray-sum",
    "minimum-string-length-after-removing-substrings": "minimum-string-length-after-removing-substrings",
    "minimum-sum-of-squared-difference": "minimum-sum-of-squared-difference",
    "minimum-swaps-to-group-all-1s-together": "minimum-swaps-to-group-all-1s-together",
    "minimum-swaps-to-group-all-1s-together-ii": "minimum-swaps-to-group-all-1s-together-ii",
    "minimum-time-difference": "minimum-time-difference",
    "minimum-time-for-k-virus-variants-to-spread": "minimum-time-for-k-virus-variants-to-spread",
    "minimum-time-to-build-blocks": "minimum-time-to-build-blocks",
    "minimum-time-to-collect-all-apples-in-a-tree": "minimum-time-to-collect-all-apples-in-a-tree",
    "minimum-time-to-finish-the-race": "minimum-time-to-finish-the-race",
    "minimum-time-to-make-rope-colorful": "minimum-time-to-make-rope-colorful",
    "minimum-time-to-repair-cars": "minimum-time-to-repair-cars",
    "minimum-time-to-visit-a-cell-in-a-grid": "minimum-time-to-visit-a-cell-in-a-grid",
    "minimum-unique-word-abbreviation": "minimum-unique-word-abbreviation",
    "minimum-window-subsequence": "minimum-window-subsequence",
    "minimum-window-substring": "minimum-window-with-characters",
    "missing-element-in-sorted-array": "missing-element-in-sorted-array",
    "missing-number": "missing-number",
    "missing-number-in-arithmetic-progression": "missing-number-in-arithmetic-progression",
    "missing-ranges": "missing-ranges",
    "monotonic-array": "monotonic-array",
    "most-beautiful-item-for-each-query": "most-beautiful-item-for-each-query",
    "most-profitable-path-in-a-tree": "most-profitable-path-in-a-tree",
    "most-stones-removed-with-same-row-or-column": "most-stones-removed-with-same-row-or-column",
    "move-pieces-to-obtain-a-string": "move-pieces-to-obtain-a-string",
    "move-zeroes": "move-zeroes",
    "moving-average-from-data-stream": "moving-average-from-data-stream",
    "multiply-strings": "multiply-strings",
    "my-calendar-i": "my-calendar-i",
    "my-calendar-ii": "my-calendar-ii",
    "n-ary-tree-postorder-traversal": "n-ary-tree-postorder-traversal",
    "n-queens": "n-queens",
    "n-queens-ii": "n-queens-ii",
    "n-th-tribonacci-number": "n-th-tribonacci-number",
    "naming-a-company": "naming-a-company",
    "nearest-exit-from-entrance-in-maze": "nearest-exit-from-entrance-in-maze",
    "neighboring-bitwise-xor": "neighboring-bitwise-xor",
    "nested-array-generator": null,
    "nested-list-weight-sum": "nested-list-weight-sum",
    "nested-list-weight-sum-ii": "nested-list-weight-sum-ii",
    "network-delay-time": "network-delay-time",
    "new-21-game": "new-21-game",
    "next-closest-time": "next-closest-time",
    "next-greater-element-i": "next-greater-element-i",
    "next-greater-element-ii": "next-greater-element-ii",
    "next-palindrome-using-same-digits": "next-palindrome-using-same-digits",
    "next-permutation": "next-permutation",
    "non-decreasing-array": "non-decreasing-array",
    "non-overlapping-intervals": "non-overlapping-intervals",
    "number-of-1-bits": "number-of-one-bits",
    "number-of-atoms": "number-of-atoms",
    "number-of-black-blocks": "number-of-black-blocks",
    "number-of-closed-islands": "number-of-closed-islands",
    "number-of-connected-components-in-an-undirected-graph": "count-connected-components",
    "number-of-corner-rectangles": "number-of-corner-rectangles",
    "number-of-days-in-a-month": "number-of-days-in-a-month",
    "number-of-dice-rolls-with-target-sum": "number-of-dice-rolls-with-target-sum",
    "number-of-distinct-islands": "number-of-distinct-islands",
    "number-of-distinct-islands-ii": "number-of-distinct-islands-ii",
    "number-of-distinct-substrings-in-a-string": "number-of-distinct-substrings-in-a-string",
    "number-of-divisible-triplet-sums": "number-of-divisible-triplet-sums",
    "number-of-enclaves": "number-of-enclaves",
    "number-of-equal-count-substrings": "number-of-equal-count-substrings",
    "number-of-flowers-in-full-bloom": "number-of-flowers-in-full-bloom",
    "number-of-good-leaf-nodes-pairs": "number-of-good-leaf-nodes-pairs",
    "number-of-good-pairs": "number-of-good-pairs",
    "number-of-good-paths": "number-of-good-paths",
    "number-of-islands": "count-number-of-islands",
    "number-of-islands-ii": "number-of-islands-ii",
    "number-of-laser-beams-in-a-bank": "number-of-laser-beams-in-a-bank",
    "number-of-longest-increasing-subsequence": "number-of-longest-increasing-subsequence",
    "number-of-matching-subsequences": "number-of-matching-subsequences",
    "number-of-music-playlists": "number-of-music-playlists",
    "number-of-nodes-in-the-sub-tree-with-the-same-label": "number-of-nodes-in-the-sub-tree-with-the-same-label",
    "number-of-pairs-of-interchangeable-rectangles": "number-of-pairs-of-interchangeable-rectangles",
    "number-of-pairs-satisfying-inequality": "number-of-pairs-satisfying-inequality",
    "number-of-people-that-can-be-seen-in-a-grid": "number-of-people-that-can-be-seen-in-a-grid",
    "number-of-provinces": "number-of-provinces",
    "number-of-senior-citizens": "number-of-senior-citizens",
    "number-of-ships-in-a-rectangle": "number-of-ships-in-a-rectangle",
    "number-of-single-divisor-triplets": "number-of-single-divisor-triplets",
    "number-of-spaces-cleaning-robot-cleaned": "number-of-spaces-cleaning-robot-cleaned",
    "number-of-students-unable-to-eat-lunch": "number-of-students-unable-to-eat-lunch",
    "number-of-sub-arrays-of-size-k-and-average-greater-than-or-equal-to-threshold": "number-of-sub-arrays-of-size-k-and-average-greater-than-or-equal-to-threshold",
    "number-of-sub-arrays-with-odd-sum": "number-of-sub-arrays-with-odd-sum",
    "number-of-subarrays-that-match-a-pattern-i": "number-of-subarrays-that-match-a-pattern-i",
    "number-of-submatrices-that-sum-to-target": "number-of-submatrices-that-sum-to-target",
    "number-of-subsequences-that-satisfy-the-given-sum-condition": "number-of-subsequences-that-satisfy-the-given-sum-condition",
    "number-of-substrings-containing-all-three-characters": "number-of-substrings-containing-all-three-characters",
    "number-of-unique-flavors-after-sharing-k-candies": "number-of-unique-flavors-after-sharing-k-candies",
    "number-of-valid-subarrays": "number-of-valid-subarrays",
    "number-of-visible-people-in-a-queue": "number-of-visible-people-in-a-queue",
    "number-of-ways-to-arrive-at-destination": "number-of-ways-to-arrive-at-destination",
    "number-of-ways-to-build-house-of-cards": "number-of-ways-to-build-house-of-cards",
    "number-of-ways-to-build-sturdy-brick-wall": "number-of-ways-to-build-sturdy-brick-wall",
    "number-of-ways-to-divide-a-long-corridor": "number-of-ways-to-divide-a-long-corridor",
    "number-of-ways-to-form-a-target-string-given-a-dictionary": "number-of-ways-to-form-a-target-string-given-a-dictionary",
    "number-of-ways-to-rearrange-sticks-with-k-sticks-visible": "number-of-ways-to-rearrange-sticks-with-k-sticks-visible",
    "number-of-ways-to-split-array": "number-of-ways-to-split-array",
    "number-of-ways-to-stay-in-the-same-place-after-some-steps": "number-of-ways-to-stay-in-the-same-place-after-some-steps",
    "number-of-zero-filled-subarrays": "number-of-zero-filled-subarrays",
    "one-edit-distance": "one-edit-distance",
    "ones-and-zeroes": "ones-and-zeroes",
    "online-stock-span": "online-stock-span",
    "open-the-lock": "open-the-lock",
    "operations-on-tree": "operations-on-tree",
    "optimal-account-balancing": "optimal-account-balancing",
    "optimal-partition-of-string": "optimal-partition-of-string",
    "optimize-water-distribution-in-a-village": "optimize-water-distribution-in-a-village",
    "out-of-boundary-paths": "out-of-boundary-paths",
    "output-contest-matches": "output-contest-matches",
    "pacific-atlantic-water-flow": "pacific-atlantic-water-flow",
    "paint-fence": "paint-fence",
    "paint-house": "paint-house",
    "paint-house-ii": "paint-house-ii",
    "painting-the-walls": "painting-the-walls",
    "pairs-of-songs-with-total-durations-divisible-by-60": "pairs-of-songs-with-total-durations-divisible-by-60",
    "palindrome-linked-list": "palindrome-linked-list",
    "palindrome-number": "palindrome-number",
    "palindrome-partitioning": "palindrome-partitioning",
    "palindrome-partitioning-ii": "palindrome-partitioning-ii",
    "palindrome-partitioning-iv": "palindrome-partitioning-iv",
    "palindrome-permutation": "palindrome-permutation",
    "palindrome-permutation-ii": "palindrome-permutation-ii",
    "palindrome-removal": "palindrome-removal",
    "palindromic-substrings": "palindromic-substrings",
    "parallel-courses": "parallel-courses",
    "parallel-courses-iii": "parallel-courses-iii",
    "parsing-a-boolean-expression": "parsing-a-boolean-expression",
    "partition-array-according-to-given-pivot": "partition-array-according-to-given-pivot",
    "partition-array-for-maximum-sum": "partition-array-for-maximum-sum",
    "partition-equal-subset-sum": "partition-equal-subset-sum",
    "partition-labels": "partition-labels",
    "partition-list": "partition-list",
    "partition-to-k-equal-sum-subsets": "partition-to-k-equal-sum-subsets",
    "pascals-triangle": "pascals-triangle",
    "pascals-triangle-ii": "pascals-triangle-ii",
    "path-crossing": "path-crossing",
    "path-sum": "path-sum",
    "path-sum-ii": "path-sum-ii",
    "path-sum-iv": "path-sum-iv",
    "path-with-maximum-gold": "path-with-maximum-gold",
    "path-with-maximum-minimum-value": "path-with-maximum-minimum-value",
    "path-with-maximum-probability": "path-with-maximum-probability",
    "path-with-minimum-effort": "path-with-minimum-effort",
    "paths-in-maze-that-lead-to-same-room": "paths-in-maze-that-lead-to-same-room",
    "peak-index-in-a-mountain-array": "peak-index-in-a-mountain-array",
    "peeking-iterator": "peeking-iterator",
    "perfect-squares": "perfect-squares",
    "perform-string-shifts": "perform-string-shifts",
    "permutation-in-string": "permutation-string",
    "permutation-sequence": "permutation-sequence",
    permutations: "permutations",
    "permutations-ii": "permutations-ii",
    "plus-one": "plus-one",
    "plus-one-linked-list": "plus-one-linked-list",
    "populating-next-right-pointers-in-each-node": "populating-next-right-pointers-in-each-node",
    "populating-next-right-pointers-in-each-node-ii": "populating-next-right-pointers-in-each-node-ii",
    "possible-bipartition": "possible-bipartition",
    "pour-water": "pour-water",
    "pour-water-between-buckets-to-make-water-levels-equal": "pour-water-between-buckets-to-make-water-levels-equal",
    "power-of-four": "power-of-four",
    "power-of-two": "power-of-two",
    "powx-n": "pow-x-n",
    "predict-the-winner": "predict-the-winner",
    "prime-subtraction-operation": "prime-subtraction-operation",
    "print-immutable-linked-list-in-reverse": "print-immutable-linked-list-in-reverse",
    "process-tasks-using-servers": "process-tasks-using-servers",
    "product-of-array-except-self": "products-of-array-discluding-self",
    "product-of-two-run-length-encoded-arrays": "product-of-two-run-length-encoded-arrays",
    "profitable-schemes": "profitable-schemes",
    "promise-pool": null,
    "promise-time-limit": null,
    "pseudo-palindromic-paths-in-a-binary-tree": "pseudo-palindromic-paths-in-a-binary-tree",
    "push-dominoes": "push-dominoes",
    "put-boxes-into-the-warehouse-i": "put-boxes-into-the-warehouse-i",
    "put-boxes-into-the-warehouse-ii": "put-boxes-into-the-warehouse-ii",
    "put-marbles-in-bags": "put-marbles-in-bags",
    "random-pick-with-weight": "random-pick-with-weight",
    "range-addition": "range-addition",
    "range-sum-of-bst": "range-sum-of-bst",
    "range-sum-of-sorted-subarray-sums": "range-sum-of-sorted-subarray-sums",
    "range-sum-query-2d-immutable": "range-sum-query-2d-immutable",
    "range-sum-query-2d-mutable": "range-sum-query-2d-mutable",
    "range-sum-query-immutable": "range-sum-query-immutable",
    "rank-transform-of-an-array": "rank-transform-of-an-array",
    "ransom-note": "ransom-note",
    "read-n-characters-given-read4": "read-n-characters-given-read4",
    "read-n-characters-given-read4-ii-call-multiple-times": "read-n-characters-given-read4-ii-call-multiple-times",
    "rearrange-array-elements-by-sign": "rearrange-array-elements-by-sign",
    "rearrange-array-to-maximize-prefix-score": "rearrange-array-to-maximize-prefix-score",
    "rearrange-string-k-distance-apart": "rearrange-string-k-distance-apart",
    "reconstruct-itinerary": "reconstruct-flight-path",
    "recover-a-tree-from-preorder-traversal": "recover-a-tree-from-preorder-traversal",
    "recover-binary-search-tree": "recover-binary-search-tree",
    "redistribute-characters-to-make-all-strings-equal": "redistribute-characters-to-make-all-strings-equal",
    "redundant-connection": "redundant-connection",
    "regions-cut-by-slashes": "regions-cut-by-slashes",
    "regular-expression-matching": "regular-expression-matching",
    "relative-sort-array": "relative-sort-array",
    "remove-9": "remove-9",
    "remove-adjacent-almost-equal-characters": "remove-adjacent-almost-equal-characters",
    "remove-all-adjacent-duplicates-in-string": "remove-all-adjacent-duplicates-in-string",
    "remove-all-adjacent-duplicates-in-string-ii": "remove-all-adjacent-duplicates-in-string-ii",
    "remove-all-ones-with-row-and-column-flips": "remove-all-ones-with-row-and-column-flips",
    "remove-all-ones-with-row-and-column-flips-ii": "remove-all-ones-with-row-and-column-flips-ii",
    "remove-boxes": "remove-boxes",
    "remove-colored-pieces-if-both-neighbors-are-the-same-color": "remove-colored-pieces-if-both-neighbors-are-the-same-color",
    "remove-covered-intervals": "remove-covered-intervals",
    "remove-duplicate-letters": "remove-duplicate-letters",
    "remove-duplicates-from-an-unsorted-linked-list": "remove-duplicates-from-an-unsorted-linked-list",
    "remove-duplicates-from-sorted-array": "remove-duplicates-from-sorted-array",
    "remove-duplicates-from-sorted-array-ii": "remove-duplicates-from-sorted-array-ii",
    "remove-duplicates-from-sorted-list": "remove-duplicates-from-sorted-list",
    "remove-duplicates-from-sorted-list-ii": "remove-duplicates-from-sorted-list-ii",
    "remove-element": "remove-element",
    "remove-interval": "remove-interval",
    "remove-k-digits": "remove-k-digits",
    "remove-linked-list-elements": "remove-linked-list-elements",
    "remove-max-number-of-edges-to-keep-graph-fully-traversable": "remove-max-number-of-edges-to-keep-graph-fully-traversable",
    "remove-nodes-from-linked-list": "remove-nodes-from-linked-list",
    "remove-nth-node-from-end-of-list": "remove-node-from-end-of-linked-list",
    "remove-outermost-parentheses": "remove-outermost-parentheses",
    "remove-stones-to-minimize-the-total": "remove-stones-to-minimize-the-total",
    "remove-sub-folders-from-the-filesystem": "remove-sub-folders-from-the-filesystem",
    "remove-vowels-from-a-string": "remove-vowels-from-a-string",
    "removing-minimum-number-of-magic-beans": "removing-minimum-number-of-magic-beans",
    "removing-stars-from-a-string": "removing-stars-from-a-string",
    "reorder-list": "reorder-linked-list",
    "reorder-routes-to-make-all-paths-lead-to-the-city-zero": "reorder-routes-to-make-all-paths-lead-to-the-city-zero",
    "reorganize-string": "reorganize-string",
    "repeated-dna-sequences": "repeated-dna-sequences",
    "replace-elements-with-greatest-element-on-right-side": "replace-elements-with-greatest-element-on-right-side",
    "restore-ip-addresses": "restore-ip-addresses",
    "reveal-cards-in-increasing-order": "reveal-cards-in-increasing-order",
    "reverse-bits": "reverse-bits",
    "reverse-integer": "reverse-integer",
    "reverse-linked-list": "reverse-a-linked-list",
    "reverse-linked-list-ii": "reverse-linked-list-ii",
    "reverse-nodes-in-k-group": "reverse-nodes-in-k-group",
    "reverse-odd-levels-of-binary-tree": "reverse-odd-levels-of-binary-tree",
    "reverse-string": "reverse-string",
    "reverse-subarray-to-maximize-array-value": "reverse-subarray-to-maximize-array-value",
    "reverse-substrings-between-each-pair-of-parentheses": "reverse-substrings-between-each-pair-of-parentheses",
    "reverse-words-in-a-string": "reverse-words-in-a-string",
    "reverse-words-in-a-string-ii": "reverse-words-in-a-string-ii",
    "reverse-words-in-a-string-iii": "reverse-words-in-a-string-iii",
    "robot-bounded-in-circle": "robot-bounded-in-circle",
    "robot-collisions": "robot-collisions",
    "robot-room-cleaner": "robot-room-cleaner",
    "roman-to-integer": "roman-to-integer",
    "rotate-array": "rotate-array",
    "rotate-function": "rotate-function",
    "rotate-image": "rotate-matrix",
    "rotate-list": "rotate-list",
    "rotating-the-box": "rotating-the-box",
    "rotting-oranges": "rotting-fruit",
    "russian-doll-envelopes": "russian-doll-envelopes",
    "same-tree": "same-binary-tree",
    "score-after-flipping-matrix": "score-after-flipping-matrix",
    "score-of-a-string": "score-of-a-string",
    "score-of-parentheses": "score-of-parentheses",
    "scramble-string": "scramble-string",
    "search-a-2d-matrix": "search-2d-matrix",
    "search-a-2d-matrix-ii": "search-a-2d-matrix-ii",
    "search-in-a-binary-search-tree": "search-in-a-binary-search-tree",
    "search-in-a-sorted-array-of-unknown-size": "search-in-a-sorted-array-of-unknown-size",
    "search-in-rotated-sorted-array": "find-target-in-rotated-sorted-array",
    "search-in-rotated-sorted-array-ii": "search-in-rotated-sorted-array-ii",
    "search-insert-position": "search-insert-position",
    "search-suggestions-system": "search-suggestions-system",
    "seat-reservation-manager": "seat-reservation-manager",
    "second-minimum-time-to-reach-destination": "second-minimum-time-to-reach-destination",
    "sell-diminishing-valued-colored-balls": "sell-diminishing-valued-colored-balls",
    "sentence-screen-fitting": "sentence-screen-fitting",
    "sentence-similarity": "sentence-similarity",
    "sentence-similarity-ii": "sentence-similarity-ii",
    "sentence-similarity-iii": "sentence-similarity-iii",
    "separate-black-and-white-balls": "separate-black-and-white-balls",
    "sequence-reconstruction": "sequence-reconstruction",
    "sequential-digits": "sequential-digits",
    "serialize-and-deserialize-binary-tree": "serialize-and-deserialize-binary-tree",
    "serialize-and-deserialize-n-ary-tree": "serialize-and-deserialize-n-ary-tree",
    "set-matrix-zeroes": "set-zeroes-in-matrix",
    "set-mismatch": "set-mismatch",
    "shift-2d-grid": "shift-2d-grid",
    "shifting-letters-ii": "shifting-letters-ii",
    "shortest-bridge": "shortest-bridge",
    "shortest-common-supersequence": "shortest-common-supersequence",
    "shortest-distance-after-road-addition-queries-i": "shortest-distance-after-road-addition-queries-i",
    "shortest-distance-from-all-buildings": "shortest-distance-from-all-buildings",
    "shortest-distance-to-target-color": "shortest-distance-to-target-color",
    "shortest-palindrome": "shortest-palindrome",
    "shortest-path-in-a-grid-with-obstacles-elimination": "shortest-path-in-a-grid-with-obstacles-elimination",
    "shortest-path-in-binary-matrix": "shortest-path-in-binary-matrix",
    "shortest-path-to-get-food": "shortest-path-to-get-food",
    "shortest-path-with-alternating-colors": "shortest-path-with-alternating-colors",
    "shortest-subarray-to-be-removed-to-make-array-sorted": "shortest-subarray-to-be-removed-to-make-array-sorted",
    "shortest-subarray-with-or-at-least-k-ii": "shortest-subarray-with-or-at-least-k-ii",
    "shortest-subarray-with-sum-at-least-k": "shortest-subarray-with-sum-at-least-k",
    "shortest-uncommon-substring-in-an-array": "shortest-uncommon-substring-in-an-array",
    "shortest-unsorted-continuous-subarray": "shortest-unsorted-continuous-subarray",
    "shortest-way-to-form-string": "shortest-way-to-form-string",
    "shortest-word-distance": "shortest-word-distance",
    "shortest-word-distance-ii": "shortest-word-distance-ii",
    "shortest-word-distance-iii": "shortest-word-distance-iii",
    "shuffle-the-array": "shuffle-the-array",
    "sign-of-the-product-of-an-array": "sign-of-the-product-of-an-array",
    "similar-rgb-color": "similar-rgb-color",
    "simplify-path": "simplify-path",
    "single-element-in-a-sorted-array": "single-element-in-a-sorted-array",
    "single-number": "single-number",
    "single-number-ii": "single-number-ii",
    "single-number-iii": "single-number-iii",
    "single-row-keyboard": "single-row-keyboard",
    "single-threaded-cpu": "single-threaded-cpu",
    sleep: null,
    "sliding-puzzle": "sliding-puzzle",
    "sliding-window-maximum": "sliding-window-maximum",
    "sliding-window-median": "sliding-window-median",
    "smallest-common-region": "smallest-common-region",
    "smallest-greater-multiple-made-of-two-digits": "smallest-greater-multiple-made-of-two-digits",
    "smallest-range-covering-elements-from-k-lists": "smallest-range-covering-elements-from-k-lists",
    "smallest-rectangle-enclosing-black-pixels": "smallest-rectangle-enclosing-black-pixels",
    "smallest-string-starting-from-leaf": "smallest-string-starting-from-leaf",
    "smallest-sufficient-team": "smallest-sufficient-team",
    "snakes-and-ladders": "snakes-and-ladders",
    "solving-questions-with-brainpower": "solving-questions-with-brainpower",
    "sort-an-array": "sort-an-array",
    "sort-array-by-increasing-frequency": "sort-array-by-increasing-frequency",
    "sort-array-by-parity": "sort-array-by-parity",
    "sort-characters-by-frequency": "sort-characters-by-frequency",
    "sort-colors": "sort-colors",
    "sort-features-by-popularity": "sort-features-by-popularity",
    "sort-linked-list-already-sorted-using-absolute-values": "sort-linked-list-already-sorted-using-absolute-values",
    "sort-list": "sort-list",
    "sort-the-jumbled-numbers": "sort-the-jumbled-numbers",
    "sort-the-people": "sort-the-people",
    "sort-transformed-array": "sort-transformed-array",
    "sparse-matrix-multiplication": "sparse-matrix-multiplication",
    "special-array-i": "special-array-i",
    "special-array-with-x-elements-greater-than-or-equal-x": "special-array-with-x-elements-greater-than-or-equal-x",
    "spiral-matrix": "spiral-matrix",
    "spiral-matrix-ii": "spiral-matrix-ii",
    "spiral-matrix-iii": "spiral-matrix-iii",
    "spiral-matrix-iv": "spiral-matrix-iv",
    "split-a-string-into-the-max-number-of-unique-substrings": "split-a-string-into-the-max-number-of-unique-substrings",
    "split-array-largest-sum": "split-array-largest-sum",
    "split-array-with-equal-sum": "split-array-with-equal-sum",
    "split-array-with-same-average": "split-array-with-same-average",
    "split-bst": "split-bst",
    "split-concatenated-strings": "split-concatenated-strings",
    "split-linked-list-in-parts": "split-linked-list-in-parts",
    "splitting-a-string-into-descending-consecutive-values": "splitting-a-string-into-descending-consecutive-values",
    sqrtx: "sqrtx",
    "squares-of-a-sorted-array": "squares-of-a-sorted-array",
    "squirrel-simulation": "squirrel-simulation",
    "step-by-step-directions-from-a-binary-tree-node-to-another": "step-by-step-directions-from-a-binary-tree-node-to-another",
    "stepping-numbers": "stepping-numbers",
    "stickers-to-spell-word": "stickers-to-spell-word",
    "stone-game": "stone-game",
    "stone-game-ii": "stone-game-ii",
    "stone-game-iii": "stone-game-iii",
    "string-compression": "string-compression",
    "string-compression-ii": "string-compression-ii",
    "string-compression-iii": "string-compression-iii",
    "string-matching-in-an-array": "string-matching-in-an-array",
    "string-transforms-into-another-string": "string-transforms-into-another-string",
    "strings-differ-by-one-character": "strings-differ-by-one-character",
    "strobogrammatic-number": "strobogrammatic-number",
    "strobogrammatic-number-ii": "strobogrammatic-number-ii",
    "strobogrammatic-number-iii": "strobogrammatic-number-iii",
    "student-attendance-record-ii": "student-attendance-record-ii",
    "subarray-product-less-than-k": "subarray-product-less-than-k",
    "subarray-sum-equals-k": "subarray-sum-equals-k",
    "subarray-sums-divisible-by-k": "subarray-sums-divisible-by-k",
    "subarrays-distinct-element-sum-of-squares-i": "subarrays-distinct-element-sum-of-squares-i",
    "subarrays-with-k-different-integers": "subarrays-with-k-different-integers",
    "subsequence-of-size-k-with-the-largest-even-sum": "subsequence-of-size-k-with-the-largest-even-sum",
    subsets: "subsets",
    "subsets-ii": "subsets-ii",
    "substring-with-concatenation-of-all-words": "substring-with-concatenation-of-all-words",
    "substrings-that-begin-and-end-with-the-same-letter": "substrings-that-begin-and-end-with-the-same-letter",
    "subtree-of-another-tree": "subtree-of-a-binary-tree",
    "subtree-removal-game-with-fibonacci-tree": "subtree-removal-game-with-fibonacci-tree",
    "successful-pairs-of-spells-and-potions": "successful-pairs-of-spells-and-potions",
    "sudoku-solver": "sudoku-solver",
    "sum-of-absolute-differences-in-a-sorted-array": "sum-of-absolute-differences-in-a-sorted-array",
    "sum-of-all-subset-xor-totals": "sum-of-all-subset-xor-totals",
    "sum-of-consecutive-subarrays": "sum-of-consecutive-subarrays",
    "sum-of-digits-in-the-minimum-number": "sum-of-digits-in-the-minimum-number",
    "sum-of-distances-in-tree": "sum-of-distances-in-tree",
    "sum-of-prefix-scores-of-strings": "sum-of-prefix-scores-of-strings",
    "sum-of-root-to-leaf-binary-numbers": "sum-of-root-to-leaf-binary-numbers",
    "sum-of-special-evenly-spaced-elements-in-array": "sum-of-special-evenly-spaced-elements-in-array",
    "sum-of-square-numbers": "sum-of-square-numbers",
    "sum-of-subarray-minimums": "sum-of-subarray-minimums",
    "sum-of-two-integers": "sum-of-two-integers",
    "sum-root-to-leaf-numbers": "sum-root-to-leaf-numbers",
    "surrounded-regions": "surrounded-regions",
    "swap-adjacent-in-lr-string": "swap-adjacent-in-lr-string",
    "swap-nodes-in-pairs": "swap-nodes-in-pairs",
    "swapping-nodes-in-a-linked-list": "swapping-nodes-in-a-linked-list",
    "swim-in-rising-water": "swim-in-rising-water",
    "symmetric-tree": "symmetric-tree",
    "synonymous-sentences": "synonymous-sentences",
    "take-gifts-from-the-richest-pile": "take-gifts-from-the-richest-pile",
    "take-k-of-each-character-from-left-and-right": "take-k-of-each-character-from-left-and-right",
    "tallest-billboard": "tallest-billboard",
    "target-sum": "target-sum",
    "task-scheduler": "task-scheduling",
    "ternary-expression-parser": "ternary-expression-parser",
    "text-justification": "text-justification",
    "the-earliest-moment-when-everyone-become-friends": "the-earliest-moment-when-everyone-become-friends",
    "the-k-th-lexicographical-string-of-all-happy-strings-of-length-n": "the-k-th-lexicographical-string-of-all-happy-strings-of-length-n",
    "the-maze": "the-maze",
    "the-maze-ii": "the-maze-ii",
    "the-maze-iii": "the-maze-iii",
    "the-most-similar-path-in-a-graph": "the-most-similar-path-in-a-graph",
    "the-number-of-beautiful-subsets": "the-number-of-beautiful-subsets",
    "the-number-of-the-smallest-unoccupied-chair": "the-number-of-the-smallest-unoccupied-chair",
    throttle: null,
    "time-based-key-value-store": "time-based-key-value-store",
    "time-needed-to-buy-tickets": "time-needed-to-buy-tickets",
    "time-needed-to-inform-all-employees": "time-needed-to-inform-all-employees",
    "time-taken-to-cross-the-door": "time-taken-to-cross-the-door",
    "top-k-frequent-elements": "top-k-elements-in-list",
    "top-k-frequent-words": "top-k-frequent-words",
    "toss-strange-coins": "toss-strange-coins",
    "transpose-matrix": "transpose-matrix",
    "trapping-rain-water": "trapping-rain-water",
    "trapping-rain-water-ii": "trapping-rain-water-ii",
    "tree-diameter": "tree-diameter",
    triangle: "triangle",
    "trim-a-binary-search-tree": "trim-a-binary-search-tree",
    "tuple-with-same-product": "tuple-with-same-product",
    "two-city-scheduling": "two-city-scheduling",
    "two-sum": "two-integer-sum",
    "two-sum-bsts": "two-sum-bsts",
    "two-sum-ii-input-array-is-sorted": "two-integer-sum-ii",
    "two-sum-iii-data-structure-design": "two-sum-iii-data-structure-design",
    "two-sum-iv-input-is-a-bst": "two-sum-iv-input-is-a-bst",
    "two-sum-less-than-k": "two-sum-less-than-k",
    "ugly-number": "ugly-number",
    "ugly-number-ii": "ugly-number-ii",
    "uncommon-words-from-two-sentences": "uncommon-words-from-two-sentences",
    "uncrossed-lines": "uncrossed-lines",
    "unique-binary-search-trees": "unique-binary-search-trees",
    "unique-binary-search-trees-ii": "unique-binary-search-trees-ii",
    "unique-email-addresses": "unique-email-addresses",
    "unique-length-3-palindromic-subsequences": "unique-length-3-palindromic-subsequences",
    "unique-morse-code-words": "unique-morse-code-words",
    "unique-paths": "count-paths",
    "unique-paths-ii": "unique-paths-ii",
    "unique-substrings-with-equal-digit-frequency": "unique-substrings-with-equal-digit-frequency",
    "unique-word-abbreviation": "unique-word-abbreviation",
    "unit-conversion-ii": "unit-conversion-ii",
    "valid-anagram": "is-anagram",
    "valid-number": "valid-number",
    "valid-palindrome": "is-palindrome",
    "valid-palindrome-ii": "valid-palindrome-ii",
    "valid-palindrome-iii": "valid-palindrome-iii",
    "valid-parentheses": "validate-parentheses",
    "valid-parenthesis-string": "valid-parenthesis-string",
    "valid-perfect-square": "valid-perfect-square",
    "valid-sudoku": "valid-sudoku",
    "valid-triangle-number": "valid-triangle-number",
    "valid-word-abbreviation": "valid-word-abbreviation",
    "valid-word-square": "valid-word-square",
    "validate-binary-search-tree": "valid-binary-search-tree",
    "validate-binary-tree-nodes": "validate-binary-tree-nodes",
    "validate-stack-sequences": "validate-stack-sequences",
    "verify-preorder-sequence-in-binary-search-tree": "verify-preorder-sequence-in-binary-search-tree",
    "verifying-an-alien-dictionary": "verifying-an-alien-dictionary",
    "vertical-order-traversal-of-a-binary-tree": "vertical-order-traversal-of-a-binary-tree",
    "walking-robot-simulation": "walking-robot-simulation",
    "walls-and-gates": "islands-and-treasure",
    "water-bottles": "water-bottles",
    "web-crawler": "web-crawler",
    "widest-pair-of-indices-with-equal-range-sum": "widest-pair-of-indices-with-equal-range-sum",
    "widest-vertical-area-between-two-points-containing-no-points": "widest-vertical-area-between-two-points-containing-no-points",
    "wiggle-sort": "wiggle-sort",
    "wildcard-matching": "wildcard-matching",
    "word-abbreviation": "word-abbreviation",
    "word-break": "word-break",
    "word-break-ii": "word-break-ii",
    "word-ladder": "word-ladder",
    "word-ladder-ii": "word-ladder-ii",
    "word-pattern": "word-pattern",
    "word-pattern-ii": "word-pattern-ii",
    "word-search": "search-for-word",
    "word-search-ii": "search-for-word-ii",
    "word-squares": "word-squares",
    "word-subsets": "word-subsets",
    "xor-queries-of-a-subarray": "xor-queries-of-a-subarray",
    "zigzag-conversion": "zigzag-conversion",
    "zigzag-iterator": "zigzag-iterator"
  };

  // src/core/mapping.ts
  var NEETCODE_ID_BY_SLUG = new Map(Object.entries(problem_table_default));
  var SLUG_BY_NEETCODE_ID = /* @__PURE__ */ new Map();
  for (const [slug, id] of NEETCODE_ID_BY_SLUG) if (id) SLUG_BY_NEETCODE_ID.set(id, slug);
  var ALGORITHMS = "Data Structures & Algorithms";
  var TOPIC_BY_TAG = {
    NeetCode150: ALGORITHMS,
    Sorting: ALGORITHMS,
    "Implement Data Structures": ALGORITHMS,
    Graphs: ALGORITHMS,
    "Dynamic Programming": ALGORITHMS,
    "Python For Beginners": "Python For Beginners",
    "Python Coding Interviews": "Python Coding Interviews",
    SQL: "SQL",
    "Python OOP": "Python OOP",
    "Design Patterns": "Design Patterns",
    "Machine Learning": "Machine Learning"
  };
  function neetcodeIdForSlug(slug) {
    return NEETCODE_ID_BY_SLUG.get(slug) ?? void 0;
  }
  function place(submission) {
    const { site: site2, problemId, tag, database } = submission;
    if (problemId.length > 150 || !PROBLEM_ID.test(problemId)) {
      return { ok: false, reason: "The problem ID is not a valid folder name." };
    }
    if (site2 === "neetcode") {
      if (tag !== void 0 && Object.hasOwn(TOPIC_BY_TAG, tag)) {
        return { ok: true, topic: TOPIC_BY_TAG[tag], problemId };
      }
      if (SLUG_BY_NEETCODE_ID.has(problemId)) return { ok: true, topic: ALGORITHMS, problemId };
      return {
        ok: false,
        reason: `The topic folder for "${problemId}" is not known yet. Open the problem on NeetCode and it is filed by itself.`
      };
    }
    const known = NEETCODE_ID_BY_SLUG.get(problemId);
    if (known) return { ok: true, topic: ALGORITHMS, problemId: known };
    const other = SLUG_BY_NEETCODE_ID.get(problemId);
    if (other) {
      return {
        ok: false,
        reason: `LeetCode's "${problemId}" has the same name as NeetCode's folder for a different problem ("${other}").`
      };
    }
    return { ok: true, topic: database ? "SQL" : ALGORITHMS, problemId };
  }

  // src/core/planner.ts
  var BULK_COMMIT_SIZE = 25;
  async function gitBlobSha(content) {
    const body = new TextEncoder().encode(content);
    const header = new TextEncoder().encode(`blob ${body.length}\0`);
    const bytes = new Uint8Array(header.length + body.length);
    bytes.set(header);
    bytes.set(body, header.length);
    const digest = await crypto.subtle.digest("SHA-1", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  var FILE = /^(.+)\/submission-(\d+)\.[^/.]+$/;
  function readFolders(snapshot) {
    const folders = /* @__PURE__ */ new Map();
    for (const [path, sha] of snapshot) {
      const match = FILE.exec(path);
      if (!match) continue;
      const folder = folderAt(folders, match[1]);
      folder.numbers.add(Number(match[2]));
      folder.pathBySha.set(sha, path);
    }
    return folders;
  }
  function folderAt(folders, path) {
    let folder = folders.get(path);
    if (!folder) folders.set(path, folder = { numbers: /* @__PURE__ */ new Set(), pathBySha: /* @__PURE__ */ new Map() });
    return folder;
  }
  async function planCommits(items, snapshot) {
    const folders = readFolders(snapshot);
    const plan = { commits: [], duplicates: [], held: [] };
    const live = [];
    const bulk = [];
    const ordered = [...items.filter((i) => i.origin === "live"), ...items.filter((i) => i.origin === "bulk")];
    for (const item of ordered) {
      const placement = place(item);
      if (!placement.ok) {
        plan.held.push({ itemId: item.id, reason: placement.reason });
        continue;
      }
      const directory = `${placement.topic}/${placement.problemId}`;
      const folder = folderAt(folders, directory);
      const sha = await gitBlobSha(item.code);
      const existing = folder.pathBySha.get(sha);
      if (existing) {
        plan.duplicates.push({ itemId: item.id, path: existing });
        continue;
      }
      const free = item.index !== void 0 && !folder.numbers.has(item.index);
      const number = free ? item.index : Math.max(-1, ...folder.numbers) + 1;
      const path = `${directory}/submission-${number}.${extensionFor(item.language)}`;
      folder.numbers.add(number);
      folder.pathBySha.set(sha, path);
      (item.origin === "live" ? live : bulk).push({
        itemId: item.id,
        path,
        problemId: placement.problemId,
        number,
        content: item.code
      });
    }
    for (const file of live) plan.commits.push({ message: addLine(file), files: [file] });
    const siteOf = new Map(items.map((i) => [i.id, i.site]));
    for (const site2 of ["neetcode", "leetcode"]) {
      const files = bulk.filter((f) => siteOf.get(f.itemId) === site2);
      for (let i = 0; i < files.length; i += BULK_COMMIT_SIZE) {
        const batch = files.slice(i, i + BULK_COMMIT_SIZE);
        const message = batch.length === 1 ? addLine(batch[0]) : `Add: ${batch.length} submissions - ${site2} bulk sync

${batch.map(addLine).join("\n")}`;
        plan.commits.push({ message, files: batch });
      }
    }
    return plan;
  }
  function addLine(file) {
    return `Add: ${file.problemId} - submission-${file.number}`;
  }

  // src/core/types.ts
  var DEFAULT_SETTINGS = {
    owner: "",
    repo: "",
    branch: "main",
    dryRun: true,
    sites: { neetcode: true, leetcode: true }
  };
  var EMPTY_HISTORY = {
    status: "idle",
    listed: false,
    problemIds: [],
    cursor: 0,
    found: 0,
    attempts: 0,
    skipped: 0,
    waitUntil: 0,
    offset: 0,
    codes: [],
    collected: false
  };

  // src/background/engine.ts
  var EMPTY = {
    settings: DEFAULT_SETTINGS,
    token: "",
    tokenExpiresAt: "",
    queue: [],
    preview: null,
    errors: [],
    lastSync: null,
    alreadySaved: 0,
    block: null,
    history: EMPTY_HISTORY,
    leetcodeHistory: EMPTY_HISTORY,
    leetcodeSaved: [],
    tags: {},
    counts: {}
  };
  var UNTIL_RETRY = Number.MAX_SAFE_INTEGER;
  var MAX_CONFLICTS = 5;
  var STEP_DELAY = { neetcode: 1500, leetcode: 2e3 };
  var SITES = ["neetcode", "leetcode"];
  var STEP_ATTEMPTS = 4;
  var LONGEST_SLEEP = 2e4;
  var NAME = { neetcode: "NeetCode", leetcode: "LeetCode" };
  var HISTORY_KEY = { neetcode: "history", leetcode: "leetcodeHistory" };
  var FAILURES = {
    no_tab: (site2) => `Open ${site2}.${site2 === "neetcode" ? "io" : "com"} in a tab, sign in, then press Resume.`,
    signed_out: (site2) => `${NAME[site2]} did not accept the request. Reload your signed-in ${NAME[site2]} tab, then press Resume.`,
    rate_limited: (site2) => `${NAME[site2]} asked to slow down. Waiting before the next request.`,
    failed: (site2) => `${NAME[site2]} did not answer as expected. Trying again shortly.`
  };
  var sameTarget = (a, b) => a.owner === b.owner && a.repo === b.repo && a.branch === b.branch;
  function checkSettings(value) {
    const v = value ?? {};
    const field = (key) => typeof v[key] === "string" ? v[key].trim() : "";
    const owner = field("owner");
    const repo = field("repo");
    const branch = field("branch");
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) return "Enter the owner's GitHub username.";
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || /^\.+$/.test(repo)) return "Enter the repo name only, not its link.";
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch) || /\.\.|^\/|\/$|\/\//.test(branch)) return "Enter a valid branch name.";
    const sites = v.sites ?? {};
    return {
      owner,
      repo,
      branch,
      // Anything other than an explicit false keeps writes off.
      dryRun: v.dryRun !== false,
      sites: { neetcode: sites.neetcode !== false, leetcode: sites.leetcode !== false }
    };
  }
  var Engine = class {
    #options;
    #now;
    #sleep;
    #lock = Promise.resolve();
    #sync;
    #syncAgain = false;
    #walks = /* @__PURE__ */ new Map();
    /** Live submissions whose page is waiting to hear what happened. */
    #notices = /* @__PURE__ */ new Map();
    constructor(options) {
      this.#options = options;
      this.#now = options.now ?? Date.now;
      this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }
    // ---- State -------------------------------------------------------------
    async #read() {
      const stored = await this.#options.store.get(Object.keys(EMPTY));
      return { ...EMPTY, ...stored };
    }
    /** Reads, changes and saves state as one step, so no two updates overlap. */
    #update(change) {
      const run = this.#lock.then(async () => {
        const state = await this.#read();
        const changes = change(state);
        if (changes) await this.#options.store.set(changes);
        return { ...state, ...changes };
      });
      this.#lock = run.catch(() => {
      });
      return run;
    }
    async publicState() {
      const state = await this.#read();
      const { token, queue, settings, tokenExpiresAt, preview, errors, lastSync, alreadySaved, block } = state;
      const summary = (h) => ({
        status: h.status,
        cursor: h.cursor,
        total: h.problemIds.length,
        found: h.found,
        waitUntil: h.waitUntil,
        ...h.message ? { message: h.message } : {}
      });
      return {
        settings,
        tokenExpiresAt,
        preview,
        errors,
        lastSync,
        alreadySaved,
        block,
        hasToken: token !== "",
        connected: token !== "" && settings.owner !== "" && settings.repo !== "",
        pending: queue.filter((i) => !i.held).length,
        held: queue.filter((i) => i.held).map((i) => ({ problemId: i.problemId, reason: i.held })),
        histories: { neetcode: summary(state.history), leetcode: summary(state.leetcodeHistory) }
      };
    }
    // ---- Commands ----------------------------------------------------------
    /** Continues whatever a stopped worker left behind. */
    async resume() {
      for (const site2 of SITES) void this.#startWalk(site2);
      await this.sync();
    }
    /** Records the event. Returns the ID of a submission that `notice` can report on. */
    async onNeetCodeEvent(event) {
      const { problemId } = event;
      let id;
      await this.#update((state) => {
        if (event.kind === "problem") {
          return {
            ...event.tag ? { tags: { ...state.tags, [problemId]: event.tag } } : {},
            ...event.historyLength === void 0 ? {} : { counts: { ...state.counts, [problemId]: event.historyLength } }
          };
        }
        const index = Object.hasOwn(state.counts, problemId) ? state.counts[problemId] : void 0;
        const counts = index === void 0 ? state.counts : { ...state.counts, [problemId]: index + 1 };
        if (!event.accepted || !state.settings.sites.neetcode) return { counts };
        const item = this.#item("neetcode", "live", {
          problemId,
          language: event.language,
          code: event.code,
          ...index === void 0 ? {} : { index },
          ...event.submittedAt ? { submittedAt: event.submittedAt } : {}
        });
        id = item.id;
        return { counts, queue: enqueue(state.queue, [item]) };
      });
      if (id) this.#notices.set(id, void 0);
      void this.sync();
      return id;
    }
    async onLeetCodeEvent(event) {
      const { problemId, language, code: code2 } = event;
      const item = this.#item("leetcode", "live", {
        problemId,
        language,
        code: code2,
        ...isDatabaseLanguage(language) ? { database: true } : {}
      });
      const state = await this.#update(
        ({ settings, queue }) => settings.sites.leetcode ? { queue: enqueue(queue, [item]) } : void 0
      );
      if (!state.settings.sites.leetcode) return void 0;
      this.#notices.set(item.id, void 0);
      void this.sync();
      return item.id;
    }
    /**
     * Waits for the submission's sync to finish and says what happened. Names the
     * file but not the problem, which some people hide while practising.
     */
    async notice(id) {
      await this.sync();
      const known = this.#notices.get(id);
      this.#notices.delete(id);
      if (known) return known;
      const { token, settings, block } = await this.#read();
      if (!token || !settings.repo) return { text: "Accepted solution picked up. Finish setup in Options to save it.", problem: true };
      if (block && block.until > this.#now()) return { text: `Accepted solution picked up, not saved yet. ${block.message}`, problem: true };
      return { text: "Accepted solution picked up. It is waiting to be saved.", problem: false };
    }
    #tell(id, text, problem = false) {
      if (this.#notices.has(id)) this.#notices.set(id, { text, problem });
    }
    #item(site2, origin, fields) {
      return { id: crypto.randomUUID(), site: site2, origin, queuedAt: this.#now(), ...fields };
    }
    async saveSettings(value, token) {
      const settings = checkSettings(value);
      if (typeof settings === "string") return settings;
      const newToken = typeof token === "string" ? token.trim() : "";
      if (newToken && !/^[A-Za-z0-9_]{20,300}$/.test(newToken)) return "That does not look like a GitHub token.";
      await this.#update((state) => ({
        settings: { ...settings, sites: state.settings.sites },
        block: null,
        ...sameTarget(settings, state.settings) ? {} : { preview: null, leetcodeSaved: [] },
        ...newToken ? { token: newToken, tokenExpiresAt: "" } : {}
      }));
      void this.sync();
      return void 0;
    }
    async removeToken() {
      await this.#update(() => ({ token: "", tokenExpiresAt: "", block: null }));
    }
    async setSite(site2, on) {
      if (site2 !== "neetcode" && site2 !== "leetcode" || typeof on !== "boolean") return;
      await this.#update(({ settings }) => ({ settings: { ...settings, sites: { ...settings.sites, [site2]: on } } }));
      if (!on) await this.cancelHistory(site2);
    }
    async retry() {
      await this.#update(() => ({ block: null, errors: [] }));
      await this.sync();
    }
    /** Empties the queue. Nothing on GitHub changes. */
    async discardPending() {
      await this.#update(() => ({ queue: [], preview: null, block: null }));
    }
    async testConnection() {
      const state = await this.#read();
      if (!state.token || !state.settings.repo) throw new Error("Save the token, owner and repo first.");
      const client = this.#client(state);
      try {
        return await client.testConnection();
      } finally {
        await this.#rememberExpiry(client);
      }
    }
    // ---- Writing to GitHub ---------------------------------------------------
    #client(state) {
      return new GitHubClient(state.token, state.settings, {
        ...this.#options.fetch ? { fetch: this.#options.fetch } : {},
        ...state.tokenExpiresAt ? { tokenExpiresAt: state.tokenExpiresAt } : {}
      });
    }
    async #rememberExpiry(client) {
      const expiry = client.tokenExpiresAt;
      if (expiry) await this.#update((s) => s.tokenExpiresAt === expiry ? void 0 : { tokenExpiresAt: expiry });
    }
    /** Works through the queue. Only one pass runs at a time. */
    sync() {
      if (this.#sync) {
        this.#syncAgain = true;
        return this.#sync;
      }
      this.#sync = (async () => {
        try {
          do {
            this.#syncAgain = false;
            await this.#syncOnce();
          } while (this.#syncAgain);
        } finally {
          this.#sync = void 0;
          await this.#updateWakeups();
        }
      })();
      return this.#sync;
    }
    async #syncOnce() {
      for (let conflicts = 0; ; ) {
        const state = await this.#read();
        if (!state.token || !state.settings.repo) return;
        if (state.block && state.block.until > this.#now()) return;
        const items = readyItems(state);
        if (items.length === 0) return;
        const client = this.#client(state);
        try {
          await this.#updateWakeups();
          await this.#writeQueue(client, state, items);
          await this.#update((s) => s.block ? { block: null } : void 0);
          return;
        } catch (error) {
          const failure = error instanceof GitHubError ? error : new GitHubError("unavailable", "Something went wrong while syncing.");
          if (failure.code === "conflict" && ++conflicts < MAX_CONFLICTS) {
            await this.#sleep(300 * 2 ** conflicts);
            continue;
          }
          await this.#block(failure);
          return;
        } finally {
          await this.#rememberExpiry(client);
        }
      }
    }
    async #writeQueue(client, state, items) {
      const { settings } = state;
      const head = await client.readHead();
      const plan = await planCommits(items, head.files);
      const done = new Set(plan.duplicates.map((d) => d.itemId));
      const held = new Map(plan.held.map((h) => [h.itemId, h.reason]));
      const planned = new Set(items.map((i) => i.id));
      await this.#update((s) => ({
        ...settings.dryRun ? {} : { leetcodeSaved: remember(s, done) },
        alreadySaved: s.alreadySaved + s.queue.filter((i) => done.has(i.id)).length,
        queue: s.queue.filter((i) => !done.has(i.id)).map((i) => {
          if (!planned.has(i.id)) return i;
          const { held: _old, ...item } = i;
          const reason = held.get(i.id);
          return reason ? { ...item, held: reason } : item;
        }),
        preview: settings.dryRun && s.settings.dryRun && sameTarget(settings, s.settings) ? { at: this.#now(), commits: plan.commits.map((c) => ({ message: c.message, paths: c.files.map((f) => f.path) })) } : null
      }));
      for (const { itemId } of plan.duplicates) this.#tell(itemId, "Accepted. This code is already in your repo.");
      for (const { itemId } of plan.held) this.#tell(itemId, "Accepted solution picked up, but it needs your attention. Open the extension.", true);
      if (settings.dryRun) {
        for (const file of plan.commits.flatMap((c) => c.files)) {
          this.#tell(file.itemId, `Accepted. Dry run: would save ${fileName(file.path)}.`);
        }
        return;
      }
      let tip = head;
      for (const commit of plan.commits) {
        const latest = await this.#read();
        if (latest.settings.dryRun || latest.token !== state.token || !sameTarget(latest.settings, settings)) {
          this.#syncAgain = true;
          return;
        }
        const queued = new Set(latest.queue.map((i) => i.id));
        if (!commit.files.every((f) => queued.has(f.itemId))) {
          this.#syncAgain = true;
          return;
        }
        tip = await client.commit(tip, commit);
        const written = new Set(commit.files.map((f) => f.itemId));
        for (const file of commit.files) this.#tell(file.itemId, `Accepted. Saved to GitHub as ${fileName(file.path)}.`);
        await this.#update((s) => ({
          leetcodeSaved: remember(s, written),
          queue: s.queue.filter((i) => !written.has(i.id)),
          lastSync: { at: this.#now(), message: commit.message.split("\n")[0], files: commit.files.length }
        }));
      }
    }
    async #block(error) {
      await this.#update((state) => {
        const attempts = (state.block?.attempts ?? 0) + 1;
        const passing = error.code === "unavailable" || error.code === "conflict";
        const until = error.code === "rate_limited" ? error.retryAt ?? this.#now() + 6e4 : passing ? this.#now() + Math.min(3e4 * 2 ** (attempts - 1), 36e5) : UNTIL_RETRY;
        return {
          block: { until, attempts, code: error.code, message: error.message },
          errors: addError(state.errors, this.#now(), error.code, error.message)
        };
      });
    }
    async #updateWakeups() {
      const state = await this.#read();
      const waiting = state.token !== "" && state.block?.until !== UNTIL_RETRY && !state.settings.dryRun && readyItems(state).some((i) => !i.held);
      const blockedPreview = state.settings.dryRun && state.block !== null && state.block.until !== UNTIL_RETRY;
      await this.#options.setWakeups(waiting || blockedPreview || SITES.some((site2) => state[HISTORY_KEY[site2]].status === "running"));
    }
    // ---- Past submissions ----------------------------------------------------
    async startHistory(site2) {
      const key = HISTORY_KEY[site2];
      await this.#update((state) => {
        const history = state[key];
        if (history.status === "running" || !state.settings.sites[site2]) return void 0;
        const continuing = history.status === "cancelled" || history.status === "failed";
        const kept = continuing ? withoutMessage({ ...EMPTY_HISTORY, ...history }) : EMPTY_HISTORY;
        return { [key]: { ...kept, status: "running", attempts: 0, skipped: 0, waitUntil: 0 } };
      });
      void this.#startWalk(site2);
    }
    async cancelHistory(site2) {
      const key = HISTORY_KEY[site2];
      await this.#update(
        (state) => state[key].status === "running" ? { [key]: { ...withoutMessage(state[key]), status: "cancelled" } } : void 0
      );
      void this.sync();
    }
    /** Forgets the saved position, so the next start covers everything again. */
    async resetHistory(site2) {
      const key = HISTORY_KEY[site2];
      await this.#update(
        (state) => state[key].status === "running" ? void 0 : { [key]: EMPTY_HISTORY, ...site2 === "leetcode" ? { leetcodeSaved: [] } : {} }
      );
    }
    #startWalk(site2) {
      const current = this.#walks.get(site2);
      if (current) return current;
      const walk = this.#walkHistory(site2).finally(() => {
        this.#walks.delete(site2);
        return this.sync();
      });
      this.#walks.set(site2, walk);
      return walk;
    }
    /** Waits for current background work. Used by tests. */
    async settled() {
      while (this.#walks.size > 0 || this.#sync) await Promise.all([...this.#walks.values(), this.#sync]);
    }
    async #walkHistory(site2) {
      const key = HISTORY_KEY[site2];
      for (; ; ) {
        const state = await this.#read();
        const history = state[key];
        if (history.status !== "running") return;
        await this.#options.setWakeups(true);
        const wait = history.waitUntil - this.#now();
        if (wait > LONGEST_SLEEP) return;
        if (wait > 0) {
          await this.#sleep(wait);
          continue;
        }
        const request = nextRequest(site2, history);
        if (!request) {
          await this.#update(
            (s) => s[key].status === "running" ? { [key]: { ...withoutMessage(s[key]), status: "done" } } : void 0
          );
          return;
        }
        const reply = await this.#options.askPage(site2, request);
        let before = 0;
        const after = await this.#update((s) => {
          before = bulkCount(s, site2);
          return this.#recordStep(site2, s, request, reply);
        });
        if (Math.floor(bulkCount(after, site2) / BULK_COMMIT_SIZE) > Math.floor(before / BULK_COMMIT_SIZE)) void this.sync();
      }
    }
    #recordStep(site2, state, request, reply) {
      const key = HISTORY_KEY[site2];
      const history = state[key];
      if (history.status === "idle" || JSON.stringify(nextRequest(site2, history)) !== JSON.stringify(request)) return void 0;
      if (history.status !== "running" && !reply?.ok) return void 0;
      const now = this.#now();
      const pause = now + STEP_DELAY[site2] + Math.random() * 500;
      if (reply?.ok) {
        const { history: moved, ...changes } = this.#advance(state, history, reply);
        return { ...changes, [key]: { ...withoutMessage(moved), attempts: 0, skipped: 0, waitUntil: pause } };
      }
      const base = withoutMessage(history);
      const reason = reply ? reply.reason : "no_tab";
      const message = FAILURES[reason](site2);
      if (reason === "no_tab" || reason === "signed_out") return { [key]: { ...base, status: "failed", message } };
      const attempts = history.attempts + 1;
      if (reason === "failed" && attempts >= STEP_ATTEMPTS) {
        if (!history.listed || history.skipped >= 2) {
          const stopped = `${NAME[site2]} keeps answering in a way this extension does not understand. Your position is saved.`;
          return {
            [key]: { ...base, status: "failed", message: stopped },
            errors: addError(state.errors, now, `${site2}_failed`, stopped)
          };
        }
        const problem = history.problemIds[history.cursor];
        const one = request.op === "lc-code";
        const text = one ? `Skipped one submission of "${problem}": ${NAME[site2]} did not return its code.` : `Skipped "${problem}": ${NAME[site2]} did not return its submissions.`;
        const moved = one ? afterCode(base) : nextProblem(base);
        return {
          [key]: { ...moved, attempts: 0, skipped: history.skipped + 1, waitUntil: pause },
          errors: addError(state.errors, now, `${site2}_skipped`, text)
        };
      }
      const backoff = Math.min(5e3 * 2 ** (attempts - 1), 6e5);
      const asked = reply && !reply.ok && reply.retryAfter ? reply.retryAfter * 1e3 : 0;
      return { [key]: { ...base, attempts, message, waitUntil: now + Math.max(backoff, asked) } };
    }
    /** Moves the position past a good reply and queues what it brought. */
    #advance(state, history, reply) {
      switch (reply.op) {
        case "completed": {
          const problemIds = [...new Set(reply.slugs.map((slug) => neetcodeIdForSlug(slug) ?? slug))].sort();
          return { history: { ...history, listed: true, problemIds } };
        }
        case "problem": {
          const { problemId, tag, submissions } = reply.problem;
          const items = submissions.map((s) => this.#item("neetcode", "bulk", { problemId, ...tag ? { tag } : {}, ...s }));
          return {
            queue: enqueue(state.queue, items),
            ...tag ? { tags: { ...state.tags, [problemId]: tag } } : {},
            history: { ...nextProblem(history), found: history.found + items.length }
          };
        }
        case "lc-problems": {
          const problemIds = [.../* @__PURE__ */ new Set([...history.problemIds, ...reply.page.slugs])];
          const { next } = reply.page;
          return { history: { ...history, problemIds, listed: next === null, offset: next ?? 0 } };
        }
        case "lc-submissions": {
          const codes = [.../* @__PURE__ */ new Set([...history.codes, ...reply.page.ids])];
          const { next } = reply.page;
          if (next !== null) return { history: { ...history, codes, offset: next } };
          const known = new Set(state.leetcodeSaved);
          const wanted = codes.filter((id) => !known.has(id)).reverse();
          if (wanted.length === 0) return { history: nextProblem(history) };
          return { history: { ...history, codes: wanted, collected: true, offset: 0 } };
        }
        case "lc-code": {
          const { slug, language, code: code2, submittedAt } = reply.past;
          const item = this.#item("leetcode", "bulk", {
            problemId: slug,
            language,
            code: code2,
            remoteId: history.codes[0],
            ...isDatabaseLanguage(language) ? { database: true } : {},
            ...submittedAt ? { submittedAt } : {}
          });
          return { queue: enqueue(state.queue, [item]), history: { ...afterCode(history), found: history.found + 1 } };
        }
      }
    }
  };
  function nextRequest(site2, history) {
    if (!history.listed) return site2 === "neetcode" ? { op: "completed" } : { op: "lc-problems", skip: history.offset };
    const problemId = history.problemIds[history.cursor];
    if (problemId === void 0) return void 0;
    if (site2 === "neetcode") return { op: "problem", problemId };
    if (history.collected) return { op: "lc-code", slug: problemId, id: history.codes[0] };
    return { op: "lc-submissions", slug: problemId, offset: history.offset };
  }
  function nextProblem(history) {
    return { ...history, cursor: history.cursor + 1, codes: [], collected: false, offset: 0 };
  }
  function afterCode(history) {
    const codes = history.codes.slice(1);
    return codes.length > 0 ? { ...history, codes } : nextProblem(history);
  }
  function bulkCount(state, site2) {
    return state.queue.filter((i) => i.origin === "bulk" && i.site === site2).length;
  }
  function remember(state, itemIds) {
    const ids = state.queue.flatMap((i) => i.remoteId && itemIds.has(i.id) ? [i.remoteId] : []);
    return ids.length > 0 ? [.../* @__PURE__ */ new Set([...state.leetcodeSaved, ...ids])] : state.leetcodeSaved;
  }
  function readyItems(state) {
    const waiting = new Set(
      SITES.filter((site2) => state[HISTORY_KEY[site2]].status === "running" && bulkCount(state, site2) < BULK_COMMIT_SIZE)
    );
    return state.queue.filter((i) => i.origin === "live" || !waiting.has(i.site)).map((i) => i.site === "neetcode" && i.tag === void 0 && Object.hasOwn(state.tags, i.problemId) ? { ...i, tag: state.tags[i.problemId] } : i);
  }
  function enqueue(queue, items) {
    const key = (i) => `${i.site}
${i.problemId}
${i.code}`;
    const seen = new Set(queue.map(key));
    return [...queue, ...items.filter((i) => !seen.has(key(i)) && seen.add(key(i)))];
  }
  function fileName(path) {
    return path.slice(path.lastIndexOf("/") + 1);
  }
  function withoutMessage(history) {
    const { message: _message, ...rest } = history;
    return rest;
  }
  function addError(errors, at, code2, message) {
    return [{ at, code: code2, message }, ...errors.filter((e) => e.message !== message)].slice(0, 10);
  }

  // src/background/index.ts
  var ALARM = "continue";
  var NEETCODE = "https://neetcode.io";
  var LEETCODE = "https://leetcode.com";
  var locked = chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  var engine = new Engine({
    store: {
      get: async (keys) => {
        await locked;
        return chrome.storage.local.get(keys);
      },
      set: async (values) => {
        await locked;
        await chrome.storage.local.set(values);
      }
    },
    askPage,
    setWakeups: async (on) => {
      if (on) await chrome.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
      else await chrome.alarms.clear(ALARM);
    }
  });
  async function askPage(site2, request) {
    const tabs = await chrome.tabs.query({ url: `${site2 === "leetcode" ? LEETCODE : NEETCODE}/*` });
    let answer;
    for (const tab of tabs) {
      if (tab.id === void 0) continue;
      try {
        const reply = await chrome.tabs.sendMessage(tab.id, { type: "history-request", request }, { frameId: 0 });
        if (!reply) continue;
        answer = reply;
        if (reply.ok || reply.reason !== "signed_out") return reply;
      } catch {
      }
    }
    return answer;
  }
  async function notify(tab, id) {
    const notice = await engine.notice(id);
    await chrome.tabs.sendMessage(tab, { type: "notice", notice }, { frameId: 0 }).catch(() => {
    });
  }
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) void engine.resume();
  });
  chrome.runtime.onStartup.addListener(() => void engine.resume());
  chrome.runtime.onInstalled.addListener(() => void engine.resume());
  function fromExtensionPage(sender) {
    return sender.id === chrome.runtime.id && (sender.url ?? "").startsWith(chrome.runtime.getURL(""));
  }
  function siteEvent(sender, event) {
    if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || sender.tab === void 0) return void 0;
    if (sender.origin === NEETCODE) {
      const checked = checkNeetCodeEvent(event);
      return checked && engine.onNeetCodeEvent(checked);
    }
    if (sender.origin === LEETCODE) {
      const checked = checkLeetCodeEvent(event);
      return checked && engine.onLeetCodeEvent(checked);
    }
    return void 0;
  }
  function site(value) {
    if (value !== "neetcode" && value !== "leetcode") throw new Error("Unknown site.");
    return value;
  }
  async function command(message) {
    switch (message.type) {
      case "state":
        return engine.publicState();
      case "save": {
        const problem = await engine.saveSettings(message.settings, message.token);
        if (problem) throw new Error(problem);
        return engine.publicState();
      }
      case "remove-token":
        return engine.removeToken();
      case "test":
        return engine.testConnection();
      case "set-site":
        return engine.setSite(message.site, message.on);
      case "retry":
        return engine.retry();
      case "discard":
        return engine.discardPending();
      case "history-start":
        return engine.startHistory(site(message.site));
      case "history-cancel":
        return engine.cancelHistory(site(message.site));
      case "history-reset":
        return engine.resetHistory(site(message.site));
      default:
        throw new Error("Unknown request.");
    }
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (typeof message !== "object" || message === null) return;
    const data = message;
    let work;
    if (data.type === "site-event") {
      const saved = siteEvent(sender, data.event);
      if (!saved) return;
      const tab = sender.tab.id;
      work = saved.then((id) => {
        if (id && tab !== void 0) void notify(tab, id);
      });
    } else {
      if (!fromExtensionPage(sender)) return;
      work = command(data);
    }
    work.then(
      (result) => respond({ ok: true, result }),
      (error) => respond({ ok: false, error: error instanceof Error ? error.message : "Something went wrong." })
    );
    return true;
  });
})();
