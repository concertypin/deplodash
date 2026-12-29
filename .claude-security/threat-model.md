이 파일은 Claude가 아래에 적힌 출처를 보고 쓰거나 갱신했다. 무언가가 없다, 닫혀 있다, 설정되지 않았다고 적은 곳은 그 출처에서 본 범위만 말한다.

## system

- 목적: AI 에이전트에게 범위가 제한된 GitHub 설치 토큰을 발급한다 (`README.md:5`). OIDC 발급자로서 외부 워크로드 신원 연동(WIF)용 신원 토큰도 발급한다. 소유자는 특정 클라우드 하나가 아니라 여러 신원 연동 대상에 발급할 것이라고 말한다. 허용하는 대상은 `apps/api/src/oidc/audience.ts`가 정한다.
- 구성:
  - API: Cloudflare Workers에서 도는 Hono 앱 (`apps/api/src/index.ts:23`, `apps/api/wrangler.jsonc:13`).
  - 화면: Svelte SPA. Cloudflare가 Worker를 거치지 않고 정적 파일로 제공한다. Worker가 처리하는 경로는 `run_worker_first`에 적혀 있다 (`apps/api/wrangler.jsonc:14-29`).
  - 저장소: D1 데이터베이스 하나. 에이전트, 동의, OIDC 동의, 토큰 캐시 테이블이 있다 (`apps/api/migrations/`).
  - 사용자 컴퓨터에서 도는 Git credential helper와 설치 스크립트 (`README.md:142-152`).
  - 운영자용 CLI. wrangler로 D1을 직접 읽고 쓴다 (`apps/api/scripts/agent-token-manager.ts:51-64`).
- 신뢰 대상: 소유자는 Cloudflare 계정 운영자, GitHub, main 관리자와 CI 액션을 신뢰한다고 말한다. 로그나 Cloudflare 계정에 접근할 수 있는 사람은 이미 상당한 권한을 가진 것이므로, 그 접근을 전제로 한 위험은 높게 치지 않는다. 소유자는 wrangler로 운영 자원에 접근할 수 있는 사람은 무엇이든 할 수 있으므로 사실상 경계 밖이라고 말한다.
- CI 액션을 신뢰하는 이유: 소유자는 `concertypin/action`이 운영을 망가뜨릴 만한 일을 하지 않는다고 말한다. `.github/workflows/`의 세 워크플로에서 `secrets` 참조와 배포 단계를 찾지 못했다.
- 에이전트는 완전히 신뢰하는 대상이 아니다. 코드는 저장된 동의가 있는 저장소와 권한에만 토큰을 내준다 (`apps/api/src/routes/token.ts:169-198`).
- 배포: 설정 파일의 도메인은 `deplodash.euroka.moe`이고 (`apps/api/wrangler.jsonc:7-12`), credential helper 코드는 이를 "The production custom domain"이라고 부른다 (`apps/api/scripts/deplodash-credential-helper.ts:26-27`). main에 병합하면 Cloudflare Workers Builds가 자동으로 운영에 배포한다. 이 설정은 저장소가 아니라 Cloudflare에 있고, main 커밋의 `Workers Builds: deplodash` 체크로 보인다.

## adversaries

소유자는 인터넷의 누구나 배포된 시스템에 접근할 수 있다고 말한다. 오류 응답만 받는 요청도 여기에 들어간다. 소유자는 주 사용자가 GitHub OAuth로 로그인한 사람과 에이전트 토큰을 가진 에이전트라고 말한다.

- **A1. 로그인하지 않은 외부인.** 인터넷에서 접근한다.
  - 진입점: 로그인과 콜백(`/auth/*`, `/callback`, `/logout`), 공개 문서와 메타데이터(`/.well-known/*` 등), 정적 파일. 공개 문서와 메타데이터는 비밀이 아닌 내용을 읽기 전용으로 제공한다. 인증 검사가 거절하기 전까지는 `/api/*`에도 요청을 보낼 수 있다.
- **A2. 에이전트 토큰을 가진 자.** 정상 에이전트, 프롬프트 인젝션 등으로 조종당하는 에이전트, 토큰을 훔친 자를 모두 포함한다.
  - 진입점: 토큰 발급과 승인 대기(`/api/token`, `/api/wait`, `/api/oidc/*`).
  - 동의 URL의 저장소, 권한, 저장소 생성 여부를 고를 수 있고, 그 URL이 사용자에게 전달된다 (`apps/api/src/routes/token.ts:180-197`).
- **A3. 로그인한 GitHub 사용자.** OAuth 콜백은 GitHub이 코드를 교환해 주면 세션을 만든다 (`apps/api/src/routes/oauth.ts:88-119`). 허용 사용자 목록 검사: `apps/api/src/routes/oauth.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/middleware.ts`에서 찾지 못했다.
  - 진입점: 동의 관리(`/api/consent/*`), 자기 계정과 에이전트 관리(`/api/user/*`).
  - **A3는 스스로 A2가 될 수 있다.** 대시보드에서 비어 있는 아무 `agent_id`로나 에이전트 토큰을 만들 수 있다 (`apps/api/src/routes/user.ts:269-320`). 다른 사용자의 에이전트와 비슷한 이름이나, 다른 사용자가 지워서 비게 된 이름도 고를 수 있다.
- **A4. 로그인한 사용자를 속이는 웹 공격자.** 악성 페이지로 요청을 보내게 하거나(CSRF), 조작한 동의 링크를 승인하게 하거나, 자기 계정으로 로그인시키려 한다.
- **A5. 네트워크 관찰자.** 운영 도메인은 HTTPS를 쓰고, 세션 쿠키에는 `Secure`가 붙는다 (`apps/api/src/routes/oauth.ts:112-118`). 로컬 개발은 HTTP를 쓴다 (`apps/api/.dev.vars.example:10`).
- **A6. 공급망 공격자.** main, `concertypin/action@master`, npm 의존성을 바꿀 수 있는 자다. main에 들어간 변경은 자동으로 운영에 배포된다. 소유자는 main 관리자와 CI 액션을 신뢰한다고 말한다. `/docs`는 jsDelivr에서 받은 스크립트를 대시보드와 같은 출처에서 실행한다. 버전과 내용 해시(SRI)가 고정돼 있어 CDN이 바꾼 파일은 실행되지 않고, CSP가 스펙 이외의 연결과 다른 스크립트를 막는다 (`apps/api/src/docs.ts`). 고정한 파일 자체가 악성이면 새 창을 여는 식으로 우회할 수 있다. 설치 스크립트는 main에서 파일을 받아 실행한다 (`apps/api/scripts/install-credential-helper.sh:4-9`). 소유자는 이 저장소에 푸시할 수 있는 공격자라면 이미 침해된 상태이므로 설치 파일의 체크섬 검증은 큰 의미가 없다고 말한다.

정확한 경로 목록은 `apps/api/src/route.ts`와 `apps/api/src/routes/`를 본다.

## assets

신뢰 경계를 지키는 코드:

- 에이전트 → Worker: Bearer 토큰을 D1에서 정확히 일치하는 값으로 찾는다 (`apps/api/src/middleware/agent-auth.ts:50-59`, `188-208`).
- 브라우저 → Worker: AES-GCM으로 암호화한 `HttpOnly`, `SameSite=Strict`, `Secure` 쿠키 (`apps/api/src/middleware.ts:25-121`), 로그인 검사 (`apps/api/src/middleware.ts:125-134`).
- 에이전트 → 저장소 권한: 동의 확인 (`apps/api/src/routes/token.ts:169-198`).
- 에이전트 → 클라우드 신원: OIDC 동의 확인 (`apps/api/src/routes/oidc.ts:149-167`), audience 형식 제한 (`apps/api/src/oidc/audience.ts:27-55`).
- 승인자 → 저장소: 저장소 관리자, 네임스페이스 소유자, 조직 관리자인지 확인 (`apps/api/src/routes/consent.ts:86-106`).
- 이름 재사용. `agent_id`뿐 아니라 GitHub 로그인, 조직, 저장소 이름도 주인이 바뀔 수 있다.
  - 에이전트 소유자는 숫자 ID로만 판단하고 (`apps/api/src/middleware/agent-auth.ts:95-108`), 설치 ID는 토큰을 새로 발급할 때마다 GitHub에 묻는다 (`apps/api/src/github/app.ts:12-14`, `92-144`).
  - 에이전트를 지우면 동의와 캐시된 토큰도 지워진다 (`apps/api/migrations/0001_init.sql:24`, `41`, `53`). 저장소 승인은 처리를 시작할 때 찾은 토큰을 그 에이전트가 아직 가지고 있을 때만 저장된다 (`apps/api/src/routes/consent.ts:241-291`, `apps/api/src/token/consent-service.ts:176-234`).

지킬 가치가 있는 것(소유자는 권한 상승, 특히 아무 관계 없는 사람의 권한 상승을 막는 것과 D1의 에이전트 토큰과 동의를 가장 중요하게 꼽는다. 아래 순서는 중요도가 아니다):

- GitHub App 개인 키 [`apps/api/src/types.ts:39-42`]
- OIDC 서명 키 [`apps/api/src/types.ts:61-68`]
- 세션 암호화 비밀값 `ENCRYPTION_SECRET` [`apps/api/src/types.ts:18-21`]
- GitHub OAuth 클라이언트 비밀값 [`apps/api/src/types.ts:10-13`]
- 에이전트 토큰. 만료가 없고 D1에 원문으로 저장된다 [`apps/api/SECURITY_NOTE.md:12-13`, `75-76`]
- 캐시된 GitHub 설치 토큰 [`apps/api/migrations/0001_init.sql:52-60`]
- 사용자의 GitHub OAuth 토큰. `repo read:org` 권한을 요청한다 [`apps/api/src/routes/auth.ts:90`]
- 저장소 동의와 OIDC 동의의 무결성 [`apps/api/migrations/0001_init.sql:23-48`]
- OIDC `sub`(`agent:<uid>`)의 유일성. 신뢰하는 쪽이 이 값에 권한을 건다 [`README.md:115`]. 발급자와 서명 키는 모든 사용자와 모든 신뢰하는 쪽이 함께 쓰므로, 대상이 늘면 서명 키 유출이나 `sub` 혼동의 피해 범위도 함께 커진다.
- 승인된 경우에만 저장소를 만드는 책임 [`apps/api/src/routes/token.ts:235-278`]
- 철회가 바로 다음 요청부터 적용되는 성질 [`apps/api/SECURITY_NOTE.md:71-73`]

확인할 보안 속성:

1. 에이전트 A나 그 소유자가 에이전트 B의 동의, 캐시된 토큰, OIDC 신원을 쓸 수 있는가? 에이전트 이름이나 GitHub 로그인을 다시 등록한 경우와, 이름의 주인이 바뀌기 전에 만들어진 승인 링크를 나중에 승인하는 경우도 포함한다.
2. 승인한 것보다 넓은 권한, 다른 저장소, 승인되지 않은 저장소 생성이 가능한가? 스코프를 추가할 때는 저장소 권한인지 확인한다. 조직 권한(예: `members`)은 토큰을 저장소 하나로 제한해도 조직 전체에 적용된다 (`apps/api/src/github/scopes.ts`).
3. 저장소에 권한이 없는 사용자가 동의를 만들 수 있는가?
4. 세션이 CSRF, 로그인 바꿔치기, 재사용에 버티는가?
5. 오류 응답이나 로그가 비밀값이나 비공개 정보를 흘리는가?
6. 철회와 만료가 모든 경로에서 적용되는가?
7. 한 사용자가 다른 사용자의 요청 한도나 GitHub API 할당량을 소진시킬 수 있는가?
8. 한 신뢰하는 쪽을 위해 승인하거나 발급한 신원 토큰을 다른 쪽에서 쓸 수 있는가? 새 대상을 추가할 때는 다음을 확인한다.
   - audience가 대상마다 정확히 구분되고, 동의가 그 audience에 묶이는가. Entra의 `api://AzureADTokenExchange`처럼 특정 테넌트를 가리키지 않는 고정 audience라면, 동의만으로는 어느 테넌트에서 쓰일지 제한되지 않는다.
   - 동의 화면이 어느 서비스의 무엇에 접근하게 되는지 대상마다 보여주는가 (`apps/web/src/lib/OidcConsentPage.svelte`).
   - 신뢰하는 쪽이 `sub`를 고정하도록 안내하는가.
   - 토큰을 캐시하지 않고 매번 새 `jti`로 발급하는 성질이 유지되는가 (`apps/api/src/oidc/token.ts:1-5`, `41`).
9. 적은 요청으로 D1 하루 한도를 소진시키거나 저장 용량을 채워 모두의 토큰 발급을 막을 수 있는가? 소유자는 무료 티어 수준이라 DoS가 더 쉬우니 주의하라고 말한다. 요청 수만으로 한도를 채우는 공격은 `## out-of-scope`를 본다.

## out-of-scope

아래는 저장소 자체의 서술을 옮긴 것이며, 어떤 것도 감사에서 면제하지 않는다.

- 에이전트 토큰에 만료가 없는 것은 의도한 설계다 (`apps/api/SECURITY_NOTE.md:8-20`). 토큰은 로그인한 사용자가 직접 만든다 (`apps/api/src/routes/user.ts:269-320`).
- D1에 접근할 수 있는 사람은 에이전트 토큰을 읽을 수 있다 (`apps/api/SECURITY_NOTE.md:75-76`).
- CLI는 비상 철회를 위해 소유권 검사를 우회한다 (`apps/api/SECURITY_NOTE.md:60-61`).
- 동의 링크는 재사용할 수 있고 일회용 상태가 없다 (`apps/api/SECURITY_NOTE.md:44-45`).
- KV 이전 스크립트(`migrate-kv-to-d1.ts`, `kv-to-d1.ts`)는 할 일을 마쳐 참고용으로만 남아 있고, 더는 보안 감사 대상이 아니라고 적혀 있다 (`apps/api/scripts/AGENTS.md:27`).
- 요청 수로 하루 한도를 소진시키는 DoS: 소유자는 Cloudflare 자체 방어를 믿으며, 그 방어를 통과한 요청이 하루 10만 건을 채우면 자연재해로 받아들인다고 말한다. DoS를 완벽하게 막는 것은 기대하지 않는다.
  - 적은 요청으로 D1 한도를 소진시키는 것은 여기에 들지 않는다. 위 속성 9를 본다.
- 미해결로 적힌 일: 권한 검사가 생기기 전에 만들어진 동의의 처리, 동의의 `repo_mode`를 요청에 묶을지 여부 (`TODO.md:3-4`).
- 배포자와 사용자에게 요구하는 것:
  - D1 읽기 복제와 Sessions API를 켜지 않는다 (`apps/api/AGENTS.md:91`).
  - `GITHUB_TOKEN`은 개발과 테스트에만 쓴다 (`README.md:44`).
  - `OIDC_ISSUER`를 바꾸지 않는다 (`apps/api/AGENTS.md:66`).
  - WIF 공급자에는 항상 `sub` 조건을 걸고, `agent_id`나 `owner_github_id`에 권한을 걸지 않는다 (`README.md:115`). `agent_id`는 유일하지만 (`apps/api/migrations/0001_init.sql:9`), 지워진 이름은 다른 사람이 다시 등록할 수 있다.
  - 이전 KV 네임스페이스를 지운다. 살아 있는 에이전트 토큰이 들어 있다 (`README.md:227`). 소유자는 KV 이전이 끝났다고 말한다. 소유자가 보여준 Cloudflare 대시보드에서 운영 Worker의 바인딩은 `ASSETS`, `DB`, `TOKEN_RATE_LIMITER` 셋이고 KV는 없다.

## production

- `apps/`: `apps/api`는 Worker, 마이그레이션, 테스트, 스크립트이고 `apps/web`은 Svelte 화면이다. `apps/api/scripts`는 문서에 "not a source code for production"이라고 적혀 있지만 (`apps/api/scripts/AGENTS.md:1`), credential helper 파일은 사용자에게 그대로 배포되고 (`apps/api/scripts/AGENTS.md:33`), `configure-worker-assets.mjs`는 운영 빌드의 정적 파일 설정을 만든다 (`apps/api/package.json`의 `postbuild`).
- `scripts/`: 린터 설정.
- `.github/`: CI 워크플로. `concertypin/action`의 액션을 `@master`로 쓴다 (예: `.github/workflows/test-api.yml:24`). 운영 배포는 여기가 아니라 Cloudflare Workers Builds가 한다.
- `.vscode/`: 편집기 설정.

## facts

- **언어:** TypeScript, Svelte 5, SQL, 셸 스크립트.
- **이스케이프:** Worker의 SQL 값은 `?` 바인딩으로 전달된다 (예: `apps/api/src/token/consent-service.ts:211-233`). CLI는 `sqlLiteral`로 따옴표를 처리한다 (`apps/api/scripts/d1-cli.ts:61-76`). 화면은 Svelte 템플릿으로 값을 출력하며, `{@html`과 `innerHTML`은 `apps/web/src` 검색에서 나오지 않았다.
- **직렬화:** JSON. 요청 본문은 zod로 검증한다. JWT는 RS256으로 서명한다 (`apps/api/src/oidc/signer.ts:72-89`, `apps/api/src/github/jwt.ts:40-60`).
- **세션:** 서버에 저장하지 않는다. 암호화한 쿠키 안에 GitHub 접근 토큰과 갱신 토큰이 있다.
  - 30일은 브라우저가 쿠키를 지우는 기한일 뿐이다 (`apps/api/src/middleware.ts:21`). 서버는 GitHub이 알려준 갱신 토큰의 만료 시각만 확인하며 (`apps/api/src/middleware.ts:54`), 갱신할 때마다 이 시각이 뒤로 밀린다.
  - 갱신은 요청마다 한 번만 한다. 갱신 토큰은 한 번만 쓸 수 있어서, 두 번 하면 로그인이 풀린다 (`apps/api/tests/unit/security/session-refresh.test.ts`).
  - `/logout`은 쿠키를 지운다 (`apps/api/src/routes/oauth.ts:133-155`). 이때 GitHub 토큰을 폐기하는 호출: `apps/api/src/routes/oauth.ts`에서 찾지 못했다.
  - 쿠키는 `HttpOnly`지만, 같은 출처의 스크립트는 `/api/user/token`과 `/api/user/agent/list`로 GitHub 토큰과 에이전트 토큰을 읽을 수 있다 (`apps/api/src/routes/user.ts:131-154`, `231-267`).
- **OAuth state:** 암호문으로 검증한다 (`apps/api/src/routes/oauth.ts:74-84`). state를 시작한 브라우저와 묶는 비교나 만료 시각: `apps/api/src/routes/oauth.ts`와 `apps/api/src/routes/auth.ts:74-83`에서 찾지 못했다.
- **경로 정의:** `apps/api/src/route.ts:30-45`, `apps/api/src/index.ts:23-57`, `apps/api/src/routes/`.

노출을 바꾸는 기본값과 동작:

- `GITHUB_TOKEN`이 설정되면 세션이 없는 요청도 `authGuard`를 통과해 그 토큰의 권한으로 처리된다 (`apps/api/src/middleware.ts:127-131`). 운영에서 이 값을 거부하는 코드: `apps/api/src/middleware.ts`에서 찾지 못했다.
- 요청 제한은 키마다 10초에 10회다 (`apps/api/wrangler.jsonc:58-67`). Cloudflare 지점마다 따로 세는 근사치다 [Cloudflare Docs: Rate Limiting binding]. 바인딩이 없거나 오류가 나면 제한하지 않는다 (`apps/api/src/rate-limit.ts:11-18`).
- 에이전트 경로의 요청 제한은 토큰 인증 뒤에 적용된다 (`apps/api/src/routes/token.ts:111`, `159-163`). `/api/user/*`와 `GET /api/consent/oidc/agent`의 요청 제한: `apps/api/src/routes/user.ts`와 `apps/api/src/routes/consent.ts:451-475`에서 찾지 못했다.
- `OIDC_ISSUER`는 설정 파일에 있고, 서명 키까지 있어야 OIDC 기능이 켜진다 (`apps/api/wrangler.jsonc:38`, `apps/api/src/oidc/issuer.ts:85-103`). 배포본에 서명 키가 있는지는 이 출처로 알 수 없다.
- OIDC 대상은 허용 목록 방식이다. 일치하는 규칙이 없는 audience는 거절한다 (`apps/api/src/oidc/audience.ts:44-55`).
- Workers 관측 기능이 켜져 있다 (`apps/api/wrangler.jsonc:31-33`). 동의 철회 때 저장소 이름과 권한을 로그에 남긴다 (`apps/api/src/routes/consent.ts:375-379`). `logger()`는 모든 요청의 경로를 쿼리 문자열까지 남기므로, `/callback`의 `code`와 `state`도 들어간다 (`apps/api/src/index.ts:23`).
- `POST /api/consent`의 500 응답은 "GitHub "로 시작하는 오류만 그대로 돌려주고, 나머지는 일반 문구로 바꾼다 (`apps/api/src/routes/consent.ts:294-310`). 그대로 돌려주는 GitHub 클라이언트 오류에는 GitHub 응답 본문이 최대 500자 들어간다 (`apps/api/src/github.ts:63-74`). 이 요청은 승인자 본인의 토큰으로 보낸 것이다.
- OAuth 실패 메시지는 세션과 같은 키로 암호화해 브라우저에 돌려준다 (`apps/api/src/routes/oauth.ts:124-129`).
- `/docs`(`apps/api/src/docs.ts`)를 뺀 나머지의 CSP, `X-Frame-Options`, `frame-ancestors` 설정: `apps/api/src/index.ts`, `apps/api/src/route.ts`, `apps/api/src/middleware.ts`, `apps/api/wrangler.jsonc`, `apps/web/public/_headers`에서 찾지 못했다.
- 저장소 존재 확인용 설치 토큰은 `administration: write`로, 저장소를 지정하지 않고 요청한다 (`apps/api/src/github/app.ts:209-213`). 에이전트에게 주는 토큰은 저장소 하나로 제한해 요청한다 (`apps/api/src/github/app.ts:197-202`).
- 저장소 동의는 90일 뒤 만료된다 (`apps/api/src/token/consent-service.ts:15`). OIDC 동의 테이블에는 만료 열이 없다 (`apps/api/migrations/0001_init.sql:40-48`).
- 저장소 동의를 철회하면 그 동의와 함께, 그 에이전트가 해당 저장소에 대해 가진 캐시 토큰을 모두 지운다 (`apps/api/src/token/consent-service.ts:272-301`). 에이전트가 이미 받아 간 토큰은 GitHub이 정한 만료 시각까지 유효하다. 이미 발급한 설치 토큰을 GitHub에서 폐기하는 호출: `apps/api/src/routes/consent.ts`, `apps/api/src/token/consent-service.ts`, `apps/api/src/github/app.ts`에서 찾지 못했다.
- D1의 만료된 행은 읽을 때 `expires_at`으로 거른다 (`apps/api/src/token/consent-service.ts:46`, `67`, `246`, `apps/api/src/token/cache.ts:29`). 하루 한 번 cron이 만료된 동의와 토큰 캐시를 지운다 (`apps/api/src/db.ts:17-23`, `apps/api/wrangler.jsonc:55-57`).
- 저장소 승인 권한은 승인할 때만 확인한다 (`apps/api/src/routes/consent.ts:86-106`). 동의는 저장소 이름에 묶이며, 그 뒤 승인자가 권한을 잃거나 저장소 이름의 주인이 바뀌었는지 다시 확인하는 코드: `apps/api/src/routes/token.ts`와 `apps/api/src/token/`에서 찾지 못했다.
- 토큰 발급과 승인 대기는 지원하지 않는 스코프를 400으로 거절한다 (`apps/api/src/routes/token.ts:64-75`). 목록에서 뺀 스코프의 동의나 캐시된 토큰이 남아 있어도 쓰이지 않는다.
- 같은 에이전트, 저장소, 권한 조합의 동의는 한 행뿐이다 (`apps/api/migrations/0001_init.sql:35`). 다른 승인자가 다시 승인하면 승인자와 `repo_mode`가 새 값으로 바뀌고 (`apps/api/src/token/consent-service.ts:212-233`), 이전 승인자는 그 동의를 철회할 수 없게 된다 (`apps/api/src/token/consent-service.ts:278-300`).
- 무료 티어 한도는 Worker 요청이 하루 10만 회, D1 읽기가 하루 500만 행, 쓰기가 하루 10만 행이다. 넘으면 UTC 자정까지 요청이나 쿼리가 실패한다 [Cloudflare Docs: Workers Limits, Workers Pricing, D1 Pricing].
- `run_worker_first`에 적힌 경로의 요청은 Worker 요청 한도를 쓴다 (`apps/api/wrangler.jsonc:18-28`). 그 밖의 정적 파일 요청은 한도를 쓰지 않는다 [Cloudflare Docs: Static Assets Billing and Limitations]. 코드의 요청 제한은 Worker가 실행된 뒤에 적용되므로 이 한도를 지켜 주지 못한다.
- 에이전트 경로는 잘못된 Bearer 토큰에도 요청 제한보다 먼저 D1을 조회한다 (`apps/api/src/middleware/agent-auth.ts:188-202`, `apps/api/src/routes/token.ts:111`, `159-163`).
- 요청 하나가 D1을 여러 번 쓸 수 있다. 승인 대기는 최대 90초 동안 5초마다 다시 읽고 (`apps/api/src/token/long-poll.ts:12-13`), 저장소 승인은 권한마다 한 행을 쓴다 (`apps/api/src/token/consent-service.ts:185`).
- 사용자당 에이전트 수 제한: `apps/api/src/routes/user.ts`, `apps/api/src/middleware/agent-auth.ts`, `apps/api/migrations/`에서 찾지 못했다.
- 운영자용 CLI는 `--local`을 주지 않으면 운영 D1에 접근한다 (`apps/api/scripts/d1-cli.ts:43-53`). `list`는 에이전트 토큰을 원문으로 출력한다 (`apps/api/scripts/agent-token-manager.ts:66-79`). CLI로 만든 에이전트에는 소유자와 `uid`가 없어서 (`apps/api/scripts/agent-token-manager.ts:91-98`) 대시보드에서 철회할 수 없다 (`apps/api/src/middleware/agent-auth.ts:100-102`, `apps/api/src/routes/user.ts:343-346`).

권한 검사:

- 에이전트 인증: `apps/api/src/routes/token.ts:111`, `314`, `apps/api/src/routes/oidc.ts:115`, `202`.
- 로그인 검사: `apps/api/src/routes/consent.ts:143`, `331`, `401`, `434`, `464`, `apps/api/src/routes/user.ts:169`, `195`, `219`, `243`, `283`, `336`. `/api/user/token`은 세션 토큰이 있는지 직접 확인한다 (`apps/api/src/routes/user.ts:131-154`).
- 에이전트 소유권: 숫자 ID만 비교한다. 로그인 이름(`created_by`)은 참고용이고, ID가 없는 에이전트에는 소유자가 없다 (`apps/api/src/middleware/agent-auth.ts:95-108`). 목록, OIDC 동의 목록, 철회에 쓴다 (`apps/api/src/routes/user.ts:225`, `248`, `344`).
- OIDC 소유권: uid와 숫자 ID가 모두 있어야 한다 (`apps/api/src/middleware/agent-auth.ts:110-116`, `apps/api/src/routes/consent.ts:510`).
- 저장소 승인 권한: `apps/api/src/routes/consent.ts:222`. 에이전트가 존재하는지도 확인한다 (`apps/api/src/routes/consent.ts:241`). 승인자가 그 에이전트의 소유자인지는 확인하지 않으며, 저장소 동의 화면은 URL의 `agent_id`만 보여준다 (`apps/web/src/lib/ConsentPage.svelte:169-177`).
- 저장소 승인 링크에는 이름(`agent_id`)과 `uid`가 함께 들어 있고 (`apps/api/src/helpers.ts:46-66`), 서버는 그 이름을 지금 가진 에이전트의 `uid`와 같을 때만 승인한다 (`apps/api/src/routes/consent.ts:241-255`). `uid`가 없는 링크는 `uid`가 없는 에이전트(CLI로 만들었거나 `uid`가 생기기 전에 만든 것)에만 통한다. 대시보드에서 새로 등록한 에이전트에는 항상 `uid`가 붙으므로 (`apps/api/src/middleware/agent-auth.ts:74-89`), 옛 링크로 권한을 받지 못한다.
  - 예외: CLI로 만든 에이전트에는 `uid`가 없어서, 같은 이름을 가리키는 `uid` 없는 링크는 옛것이라도 통한다 (`apps/api/scripts/agent-token-manager.ts:91-98`). CLI를 쓰려면 wrangler로 운영 D1에 접근할 수 있어야 하므로, 위 신뢰 대상에서 말한 경계 밖의 일이다.
- 저장소 동의 철회: 승인자의 로그인 이름이 같거나 승인자 기록이 없으면 허용한다 (`apps/api/src/token/consent-service.ts:278-300`). 로그인 이름은 바뀔 수 있다.
- Origin 검사: `Origin` 헤더가 있을 때만 비교한다 (`apps/api/src/routes/consent.ts:153-156`, `336-339`, `534-537`). `/api/user/agent/create`와 `/api/user/agent/revoke`의 Origin 검사: `apps/api/src/routes/user.ts`에서 찾지 못했다.

읽지 않음: 이름이 비밀값을 나타내는 일부 파일. `apps/api/tests`에서는 `unit/db.test.ts`와 `unit/security/agent-id-reuse.test.ts`만 읽었다. `apps/api/scripts/deplodash-credential-helper.ts`는 앞부분만 읽었고, `apps/api/scripts/install-credential-helper.ts`는 검색만 했다. GitHub 이슈는 읽지 않았다. 2026-12-24에 갱신했다.
