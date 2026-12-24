이 파일은 Claude가 아래에 적힌 출처를 보고 쓰거나 갱신했다. 무언가가 없다, 닫혀 있다, 설정되지 않았다고 적은 곳은 그 출처에서 본 범위만 말한다.

## system

- 목적: AI 에이전트에게 범위가 제한된 GitHub 설치 토큰을 발급한다 (`README.md:5`). OIDC 발급자로서 외부 워크로드 신원 연동(WIF)용 신원 토큰도 발급한다. 소유자는 특정 클라우드 하나가 아니라 여러 신원 연동 대상에 발급할 것이라고 말한다. 허용하는 대상은 `apps/api/src/oidc/audience.ts`가 정한다.
- 구성:
  - API: Cloudflare Workers에서 도는 Hono 앱 (`apps/api/src/index.ts:22`, `apps/api/wrangler.jsonc:13`).
  - 화면: Svelte SPA. Worker가 정적 파일로 제공한다 (`apps/api/wrangler.jsonc:14-19`).
  - 저장소: D1 데이터베이스 하나. 에이전트, 동의, OIDC 동의, 토큰 캐시, GitHub 조회 캐시 테이블이 있다 (`apps/api/migrations/0001_init.sql:7-67`).
  - 사용자 컴퓨터에서 도는 Git credential helper와 설치 스크립트 (`README.md:142-152`).
  - 운영자용 CLI. wrangler로 D1을 직접 읽고 쓴다 (`apps/api/scripts/agent-token-manager.ts:51-64`).
- 신뢰 대상: 소유자는 Cloudflare 계정 운영자, GitHub, main 관리자와 CI 액션을 신뢰한다고 말한다. 로그나 Cloudflare 계정에 접근할 수 있는 사람은 이미 상당한 권한을 가진 것이므로, 그 접근을 전제로 한 위험은 높게 치지 않는다.
- 에이전트는 완전히 신뢰하는 대상이 아니다. 코드는 저장된 동의가 있는 저장소와 권한에만 토큰을 내준다 (`apps/api/src/routes/token.ts:161-190`).
- 배포: 설정 파일의 도메인은 `deplodash.euroka.moe`이고 (`apps/api/wrangler.jsonc:7-12`), credential helper 코드는 이를 "The production custom domain"이라고 부른다 (`apps/api/scripts/deplodash-credential-helper.ts:26-27`). main에 병합하면 Cloudflare Workers Builds가 자동으로 운영에 배포한다. 이 설정은 저장소가 아니라 Cloudflare에 있고, main 커밋의 `Workers Builds: deplodash` 체크로 보인다.

## adversaries

소유자는 인터넷의 누구나 배포된 시스템에 접근할 수 있다고 말한다.

- **A1. 로그인하지 않은 외부인.** 인터넷에서 접근한다.
  - 진입점: 로그인과 콜백(`/auth/*`, `/callback`, `/logout`), 공개 문서와 메타데이터(`/.well-known/*` 등), 정적 파일. 공개 문서와 메타데이터는 비밀이 아닌 내용을 읽기 전용으로 제공한다. 인증 검사가 거절하기 전까지는 `/api/*`에도 요청을 보낼 수 있다.
- **A2. 에이전트 토큰을 가진 자.** 정상 에이전트, 프롬프트 인젝션 등으로 조종당하는 에이전트, 토큰을 훔친 자를 모두 포함한다.
  - 진입점: 토큰 발급과 승인 대기(`/api/token`, `/api/wait`, `/api/oidc/*`).
  - 동의 URL의 저장소, 권한, 저장소 생성 여부를 고를 수 있고, 그 URL이 사용자에게 전달된다 (`apps/api/src/routes/token.ts:172-189`).
- **A3. 로그인한 GitHub 사용자.** OAuth 콜백은 GitHub이 코드를 교환해 주면 세션을 만든다 (`apps/api/src/routes/oauth.ts:55-86`). 허용 사용자 목록 검사: `apps/api/src/routes/oauth.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/middleware.ts`에서 찾지 못했다.
  - 진입점: 동의 관리(`/api/consent/*`), 자기 계정과 에이전트 관리(`/api/user/*`).
  - **A3는 스스로 A2가 될 수 있다.** 대시보드에서 비어 있는 아무 `agent_id`로나 에이전트 토큰을 만들 수 있다 (`apps/api/src/routes/user.ts:118-158`). 다른 사용자의 에이전트와 비슷한 이름이나, 다른 사용자가 지워서 비게 된 이름도 고를 수 있다.
- **A4. 로그인한 사용자를 속이는 웹 공격자.** 악성 페이지로 요청을 보내게 하거나(CSRF), 조작한 동의 링크를 승인하게 하거나, 자기 계정으로 로그인시키려 한다.
- **A5. 네트워크 관찰자.** 운영 도메인은 HTTPS를 쓰고, 세션 쿠키에는 `Secure`가 붙는다 (`apps/api/src/routes/oauth.ts:79-85`). 로컬 개발은 HTTP를 쓴다 (`apps/api/.dev.vars.example:10`).
- **A6. 공급망 공격자.** main, `concertypin/action@master`, npm 의존성을 바꿀 수 있는 자다. main에 들어간 변경은 자동으로 운영에 배포된다. 소유자는 main 관리자와 CI 액션을 신뢰한다고 말한다. 설치 스크립트는 main에서 파일을 받아 실행한다 (`apps/api/scripts/install-credential-helper.sh:4-9`). 소유자는 이 저장소에 푸시할 수 있는 공격자라면 이미 침해된 상태이므로 설치 파일의 체크섬 검증은 큰 의미가 없다고 말한다.

정확한 경로 목록은 `apps/api/src/route.ts`와 `apps/api/src/routes/`를 본다.

## assets

신뢰 경계를 지키는 코드:

- 에이전트 → Worker: Bearer 토큰을 D1에서 정확히 일치하는 값으로 찾는다 (`apps/api/src/middleware/agent-auth.ts:50-59`, `205-225`).
- 브라우저 → Worker: AES-GCM으로 암호화한 `HttpOnly`, `SameSite=Strict`, `Secure` 쿠키 (`apps/api/src/middleware.ts:25-121`), 로그인 검사 (`apps/api/src/middleware.ts:125-134`).
- 에이전트 → 저장소 권한: 동의 확인 (`apps/api/src/routes/token.ts:161-190`).
- 에이전트 → 클라우드 신원: OIDC 동의 확인 (`apps/api/src/routes/oidc.ts:155-173`), audience 형식 제한 (`apps/api/src/oidc/audience.ts:27-55`).
- 승인자 → 저장소: 저장소 관리자, 네임스페이스 소유자, 조직 관리자인지 확인 (`apps/api/src/routes/consent.ts:71-91`).
- 에이전트 이름 재사용: 에이전트를 지우면 동의와 캐시된 토큰도 지워진다 (`apps/api/migrations/0001_init.sql:24`, `41`, `53`). 저장소 승인은 처리를 시작할 때 찾은 토큰을 그 에이전트가 아직 가지고 있을 때만 저장된다 (`apps/api/src/routes/consent.ts:182-232`, `apps/api/src/token/consent-service.ts:176-234`).

지킬 가치가 있는 것(소유자는 우선순위를 모르겠다고 답했다. 아래 순서는 중요도가 아니다):

- GitHub App 개인 키 [`apps/api/src/types.ts:39-42`]
- OIDC 서명 키 [`apps/api/src/types.ts:61-68`]
- 세션 암호화 비밀값 `ENCRYPTION_SECRET` [`apps/api/src/types.ts:18-21`]
- GitHub OAuth 클라이언트 비밀값 [`apps/api/src/types.ts:10-13`]
- 에이전트 토큰. 만료가 없고 D1에 원문으로 저장된다 [`apps/api/SECURITY_NOTE.md:12-13`, `110-111`]
- 캐시된 GitHub 설치 토큰 [`apps/api/migrations/0001_init.sql:52-60`]
- 사용자의 GitHub OAuth 토큰. `repo read:org` 권한을 요청한다 [`apps/api/src/routes/auth.ts:72`]
- 저장소 동의와 OIDC 동의의 무결성 [`apps/api/migrations/0001_init.sql:23-48`]
- OIDC `sub`(`agent:<uid>`)의 유일성. 신뢰하는 쪽이 이 값에 권한을 건다 [`README.md:115`]. 발급자와 서명 키는 모든 사용자와 모든 신뢰하는 쪽이 함께 쓰므로, 대상이 늘면 서명 키 유출이나 `sub` 혼동의 피해 범위도 함께 커진다.
- 승인된 경우에만 저장소를 만드는 책임 [`apps/api/src/routes/token.ts:227-270`]
- 철회가 바로 다음 요청부터 적용되는 성질 [`apps/api/SECURITY_NOTE.md:107-108`]

확인할 보안 속성:

1. 에이전트 A나 그 소유자가 에이전트 B의 동의, 캐시된 토큰, OIDC 신원을 쓸 수 있는가? 이름을 다시 등록한 경우와, 이름의 주인이 바뀌기 전에 만들어진 승인 링크를 나중에 승인하는 경우도 포함한다.
2. 승인한 것보다 넓은 권한, 다른 저장소, 승인되지 않은 저장소 생성이 가능한가?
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

## out-of-scope

아래는 저장소 자체의 서술을 옮긴 것이며, 어떤 것도 감사에서 면제하지 않는다.

- 에이전트 토큰에 만료가 없는 것은 의도한 설계다 (`apps/api/SECURITY_NOTE.md:8-23`). 같은 문서는 근거로 "Tokens are pre-provisioned, not self-service"를 들지만, 지금은 로그인한 사용자가 직접 만들 수 있다 (`apps/api/src/routes/user.ts:118-158`).
- D1에 접근할 수 있는 사람은 에이전트 토큰을 읽을 수 있다 (`apps/api/SECURITY_NOTE.md:110-111`).
- CLI는 비상 철회를 위해 소유권 검사를 우회한다 (`apps/api/SECURITY_NOTE.md:61-62`).
- 동의 링크는 재사용할 수 있고 일회용 상태가 없다 (`apps/api/SECURITY_NOTE.md:47-48`).
- 저장소 문서는 정적 파일이 같은 출처에서 제공되므로 CSP 헤더가 더는 필요하지 않다고 본다 (`apps/api/SECURITY_NOTE.md:131-132`).
- 미해결로 적힌 일: 권한 검사가 생기기 전에 만들어진 동의의 처리, 동의의 `repo_mode`를 요청에 묶을지 여부 (`TODO.md:3-4`).
- 배포자와 사용자에게 요구하는 것:
  - D1 읽기 복제와 Sessions API를 켜지 않는다 (`apps/api/AGENTS.md:91`).
  - `GITHUB_TOKEN`은 개발과 테스트에만 쓴다 (`README.md:44`).
  - `OIDC_ISSUER`를 바꾸지 않는다 (`apps/api/AGENTS.md:66`).
  - WIF 공급자에는 항상 `sub` 조건을 걸고, `agent_id`나 `owner_github_id`에 권한을 걸지 않는다 (`README.md:115`).
  - KV에서 옮긴 뒤 안정되면 이전 KV 네임스페이스를 지운다. 살아 있는 에이전트 토큰이 들어 있다 (`README.md:225`).

## production

- `apps/`: `apps/api`는 Worker, 마이그레이션, 테스트, 스크립트이고 `apps/web`은 Svelte 화면이다. `apps/api/scripts`는 문서에 "not a source code for production"이라고 적혀 있지만 (`apps/api/scripts/AGENTS.md:1`), credential helper 파일은 사용자에게 그대로 배포된다 (`apps/api/scripts/AGENTS.md:31`).
- `scripts/`: 린터 설정.
- `.github/`: CI 워크플로. `concertypin/action`의 액션을 `@master`로 쓴다 (예: `.github/workflows/test-api.yml:24`). 운영 배포는 여기가 아니라 Cloudflare Workers Builds가 한다.
- `.security-scan/`: 이전 스캔 결과.
- `.vscode/`: 편집기 설정.

## facts

- **언어:** TypeScript, Svelte 5, SQL, 셸 스크립트.
- **이스케이프:** Worker의 SQL 값은 `?` 바인딩으로 전달된다 (예: `apps/api/src/token/consent-service.ts:211-233`). CLI는 `sqlLiteral`로 따옴표를 처리한다 (`apps/api/scripts/d1-cli.ts:61-76`). 화면은 Svelte 템플릿으로 값을 출력하며, `{@html`과 `innerHTML`은 `apps/web/src` 검색에서 나오지 않았다.
- **직렬화:** JSON. 요청 본문은 zod로 검증한다. JWT는 RS256으로 서명한다 (`apps/api/src/oidc/signer.ts:72-89`, `apps/api/src/github/jwt.ts:40-60`).
- **세션:** 서버에 저장하지 않는다. 암호화한 쿠키 안에 GitHub 접근 토큰과 갱신 토큰이 있고, 쿠키 수명은 30일이다 (`apps/api/src/middleware.ts:13-21`). `/logout`은 쿠키를 지운다 (`apps/api/src/routes/oauth.ts:99-108`). 이때 GitHub 토큰을 폐기하는 호출: `apps/api/src/routes/oauth.ts`에서 찾지 못했다.
- **OAuth state:** 암호문으로 검증한다 (`apps/api/src/routes/oauth.ts:41-51`). state를 시작한 브라우저와 묶는 쿠키 비교: `apps/api/src/routes/oauth.ts`와 `apps/api/src/routes/auth.ts`에서 찾지 못했다.
- **경로 정의:** `apps/api/src/route.ts:32-48`, `apps/api/src/index.ts:22-66`, `apps/api/src/routes/`.

노출을 바꾸는 기본값과 동작:

- `GITHUB_TOKEN`이 설정되면 세션이 없는 요청도 `authGuard`를 통과해 그 토큰의 권한으로 처리된다 (`apps/api/src/middleware.ts:127-131`).
- 요청 제한은 10초에 10회다 (`apps/api/wrangler.jsonc:48-57`). 바인딩이 없거나 오류가 나면 제한하지 않는다 (`apps/api/src/rate-limit.ts:11-18`).
- 에이전트 경로의 요청 제한은 토큰 인증 뒤에 적용된다 (`apps/api/src/routes/token.ts:88`, `150-155`). `/api/user/*`의 요청 제한: `apps/api/src/routes/user.ts`에서 찾지 못했다.
- `OIDC_ISSUER`는 설정 파일에 있고, 서명 키까지 있어야 OIDC 기능이 켜진다 (`apps/api/wrangler.jsonc:28`, `apps/api/src/oidc/issuer.ts:85-103`). 배포본에 서명 키가 있는지는 이 출처로 알 수 없다.
- OIDC 대상은 허용 목록 방식이다. 일치하는 규칙이 없는 audience는 거절한다 (`apps/api/src/oidc/audience.ts:44-55`).
- Workers 관측 기능이 켜져 있다 (`apps/api/wrangler.jsonc:21-23`). 동의 철회 때 저장소 이름과 권한을 로그에 남긴다 (`apps/api/src/routes/consent.ts:300-304`).
- `POST /api/consent`의 500 응답은 "GitHub "로 시작하는 오류만 그대로 돌려주고, 나머지는 일반 문구로 바꾼다 (`apps/api/src/routes/consent.ts:235-251`). 그대로 돌려주는 GitHub 클라이언트 오류에는 GitHub 응답 본문이 최대 500자 들어간다 (`apps/api/src/github.ts:63-74`). 이 요청은 승인자 본인의 토큰으로 보낸 것이다.
- OAuth 실패 메시지는 세션과 같은 키로 암호화해 브라우저에 돌려준다 (`apps/api/src/routes/oauth.ts:91-96`).
- CSP, `X-Frame-Options`, `frame-ancestors` 설정: `apps/api/src/index.ts`, `apps/api/src/route.ts`, `apps/api/src/middleware.ts`, `apps/api/wrangler.jsonc`에서 찾지 못했다.
- 저장소 존재 확인용 설치 토큰은 `administration: write`로, 저장소를 지정하지 않고 요청한다 (`apps/api/src/github/app.ts:255-259`). 에이전트에게 주는 토큰은 저장소 하나로 제한해 요청한다 (`apps/api/src/github/app.ts:239-244`).
- 저장소 동의는 90일 뒤 만료된다 (`apps/api/src/token/consent-service.ts:15`). OIDC 동의 테이블에는 만료 열이 없다 (`apps/api/migrations/0001_init.sql:40-48`).
- 저장소 동의를 철회하면 그 동의와 함께, 그 에이전트가 해당 저장소에 대해 가진 캐시 토큰을 모두 지운다 (`apps/api/src/token/consent-service.ts:272-301`). 에이전트가 이미 받아 간 토큰은 GitHub이 정한 만료 시각까지 유효하다. 이미 발급한 설치 토큰을 GitHub에서 폐기하는 호출: `apps/api/src/routes/consent.ts`, `apps/api/src/token/consent-service.ts`, `apps/api/src/github/app.ts`에서 찾지 못했다.

권한 검사:

- 에이전트 인증: `apps/api/src/routes/token.ts:88`, `306`, `apps/api/src/routes/oidc.ts:104`, `208`.
- 로그인 검사: `apps/api/src/routes/consent.ts:94`, `256`, `320`, `347`, `366`, `apps/api/src/routes/user.ts:62`, `74`, `84`, `94`, `121`, `163`. `/api/user/token`은 세션 토큰이 있는지 직접 확인한다 (`apps/api/src/routes/user.ts:48-59`).
- 에이전트 소유권: 숫자 ID를 우선하고, ID가 없는 기록은 로그인 이름으로 비교한다 (`apps/api/src/middleware/agent-auth.ts:100-113`). 목록, OIDC 동의 목록, 철회에 쓴다 (`apps/api/src/routes/user.ts:87`, `98`, `171`).
- OIDC 소유권: uid와 숫자 ID가 모두 있어야 한다 (`apps/api/src/middleware/agent-auth.ts:124-133`, `apps/api/src/routes/consent.ts:412`).
- 저장소 승인 권한: `apps/api/src/routes/consent.ts:167`. 에이전트가 존재하는지도 확인한다 (`apps/api/src/routes/consent.ts:182`). 승인자가 그 에이전트의 소유자인지는 확인하지 않으며, 저장소 동의 화면은 URL의 `agent_id`만 보여준다 (`apps/web/src/lib/ConsentPage.svelte:169-177`).
- 저장소 승인 링크에는 이름(`agent_id`)과 `uid`가 함께 들어 있고 (`apps/api/src/helpers.ts:46-66`), 서버는 그 이름을 지금 가진 에이전트의 `uid`와 같을 때만 승인한다 (`apps/api/src/routes/consent.ts:182-196`). `uid`가 없는 링크는 `uid`가 없는 에이전트(CLI로 만들었거나 `uid`가 생기기 전에 만든 것)에만 통한다. 대시보드에서 등록한 에이전트에는 항상 `uid`가 있으므로, 옛 링크로 이름의 새 주인이 권한을 받지 못한다.
- 저장소 동의 철회: 승인자의 로그인 이름이 같거나 승인자 기록이 없으면 허용한다 (`apps/api/src/token/consent-service.ts:278-300`). 로그인 이름은 바뀔 수 있다.
- Origin 검사: `Origin` 헤더가 있을 때만 비교한다 (`apps/api/src/routes/consent.ts:102-105`, `261-264`, `436-439`). `/api/user/agent/create`와 `/api/user/agent/revoke`의 Origin 검사: `apps/api/src/routes/user.ts`에서 찾지 못했다.

읽지 않음: 이름이 비밀값을 나타내는 일부 파일. `apps/api/tests`는 읽지 않았고, `apps/web/src/lib/HomePage.svelte`와 `apps/api/scripts/install-credential-helper.ts`는 검색만 했다.
