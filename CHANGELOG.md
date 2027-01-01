# Changelog

## 2.0.0-beta.2 - 2026-12-15

- 위임 태그에서 지원되는 속성만 구분해 읽고 잘못된 대상 지정을 거부합니다.
- Linux 테스트용 CLI와 EC2 실행 파일의 권한을 보존했습니다.
- [공개 데모](https://nerueldev.github.io/project-espera-portfolio/)와 [배포 검증 기록](docs/development/beta-2.md)을 연결했습니다.


## 2.0.0-beta.1 - 2026-12-15

- 화면에서 세 시나리오를 바로 시작할 수 있는 체험 가이드를 추가했습니다.
- 하위 경로에서도 열리는 정적 웹 빌드와 설치 없이 여는 단일 HTML을 제공합니다.
- 인터넷이 차단된 로컬 파일과 가상 하위 경로에서 같은 작업을 다시 열고 승인하는 [배포본 테스트](scripts/check-demo.mjs)를 추가했습니다.


## 2.0.0-alpha.5 - 2026-12-15

- 저장소 차단과 손상, 잘못된 링크, 화면 다운로드 실패에 대한 [복구 동작](docs/development/alpha-5.md)을 추가했습니다.


## 2.0.0-alpha.4 - 2026-12-15

- 첫 방문에는 역할 흐름과 세 가지 체험을, 모바일 재방문에는 이전 대화와 빠른 시작을 제공합니다.
- 위임 작업 열기와 허용·거부 동선을 정리하고 다크 모드, 터치 영역, 키보드 초점 이동과 복귀를 개선했습니다.
- 대화방과 새 대화 화면을 분리해 첫 화면에서 불러오는 코드를 줄였습니다. [검증과 한계](docs/development/alpha-4.md)


## 2.0.0-alpha.3 - 2026-12-15

- AWS와 로그인 없이 지휘·토론·기억을 시연하는 정적 데모를 추가했습니다.
- 작업 승인과 거부, 새로고침 복구, 기억 반영, 모바일 중지와 초기화를 브라우저 테스트에 포함했습니다.
- [설계 결정과 개발 로그](docs/README.md)를 이전 두 단계까지 정리했습니다.

## 2.0.0-alpha.2 - 2026-12-15

- 지휘방의 작업 대기 기한을 상태 조회 실패와 분리했습니다. 중지 여부가 불분명하면 기록을 남기고 재연결 후 확인합니다.
- 늦게 도착한 생성·조회 응답이 다음 요청을 변경하지 않도록 위임 묶음을 구분했습니다. 생성 응답을 잃으면 메시지 ID로 기존 작업을 찾습니다.
- 기억 추출이 활성화된 지휘방은 중간 위임문을 건너뛰고 마지막 지휘자 답변만 기억 후보 추출에 사용합니다.
- 대화와 작업 상세 화면에서 재연결 후 상태를 다시 읽습니다. 중지 요청이 실패하면 다시 시도할 수 있습니다.
- 실제 AgentLink 로직과 로컬 SQLite, 모의 Paseo 및 브라우저로 장애 처리를 검증합니다. 운영 배포는 포함하지 않습니다.

## 2.0.0-alpha.1 - 2026-12-15

- 대화방과 작업 위임을 중심으로 2.0 개발 문서를 정리하고 기존 1.0 문서를 구분했습니다.
- 모든 워크스페이스 버전을 통일하고 전체 빌드에 EC2 실행기인 agentd를 포함했습니다.
- Paseo SDK와 Zod 등 의존성을 갱신했습니다. 방별 모델 설정은 일부 AI만 지정할 수 있습니다.
- Windows에서 테스트용 CLI를 실행할 수 있게 하고 로컬 SQLite 재시작 시 열 중복 오류를 수정했습니다.
- 브라우저 테스트를 임시 DB로 분리하고 지휘방 설정, 프로젝트 관리, 모바일 인증 흐름, 오프라인 상태를 검증합니다.
- 이번 검증에는 AWS 배포, 실제 CLI 작업, 운영 데이터가 포함되지 않습니다.

## 1.0.0 - 2026-09-26

First stable release of Project Espera.

### Interface redesign

- Replaced the top navigation bar and mobile bottom sheet with a ChatGPT-style layout: a collapsible left sidebar with new chat, chat search, Projects/Memory/Persona links, conversations grouped by Today, Yesterday, Previous 7 days, Previous 30 days, and month, a rename/delete menu per conversation, and the account menu at the bottom. On mobile the sidebar is a slide-in drawer.
- Moved Settings into a dialog. The General tab covers theme (light, dark, system), language (Korean, English), and keyboard shortcuts; the Connections tab lists saved connections and the add-connection form.
- Added Quick setup presets for OpenAI-compatible connections: FactChat, OpenRouter, DeepSeek, and Groq. The FactChat preset fills in `https://factchat-cloud.mindlogic.ai/v1/gateway`.
- Added a model picker in the chat header, a centered empty state with the composer, a project scope picker in the composer, and copy/regenerate/delete message actions.
- Added light and dark themes, a self-hosted Pretendard font, and a new monochrome starlight logo and favicon. The in-app logo follows the text color, so it is black in the light theme and white in the dark theme.
- Error messages are now fully localized. The UI shows a Korean or English message chosen from the server's error code (for example an invalid API key, a rate limit, or an unreachable server) instead of the raw English server text.
- Added keyboard shortcuts: `Ctrl+Shift+O` new chat, `Ctrl+Shift+S` toggle sidebar, `Ctrl+K` or `/` search chats.

### Security and hardening

- Untrusted remote images in AI replies are no longer rendered as Markdown images, preventing data exfiltration through attacker-controlled image URLs.
- Expired OAuth state and session rows are purged.
- Memory edits now check ownership and lifecycle status more strictly.
- Conversation and context-run lookups now require a user ID. Auth mode defaults to `required`; only the local dev server opts into `optional`.
- Chat requests that omit `projectId` for an existing conversation now inherit that conversation's project context.
- Saving a provider connection with an ID owned by another user now creates a new connection instead of failing with a server error.
- A provider rejecting an API key (upstream 401 or 403) is now reported as `422` instead of `401`, so a wrong key during model discovery or connection validation shows an error instead of signing the user out.

### Deployment

- The client login origin is configurable at build time with `VITE_AUTH_ORIGIN`. Production builds default to the hosted Worker and development builds use the same origin. The Pages Function continues to read `ESPERA_API_ORIGIN`.
- Documented the full self-hosting flow in `DEPLOYMENT.md`.
- Added an MIT license.
- Removed the internal `CURRENT_STATE.md` status notes; release history now lives in this changelog.

## 1.0.0-beta.3 - 2026-09-24

- Added `factchat-cloud.mindlogic.ai` to the hosted OpenAI-compatible API allowlist.
- Confirmed the FactChat HTTPS endpoint is reachable; configure its Base URL as `https://factchat-cloud.mindlogic.ai/v1/gateway`.
- This release changed only the Worker allowlist; the hosted Pages client stayed on the beta.2 build.

## 1.0.0-beta.2 - 2026-09-24

- Added hosted support for OpenAI-compatible APIs from the configured provider host allowlist: OpenRouter, DeepSeek, Groq, Together, Fireworks, Mistral, xAI, Cerebras, SiliconFlow, Novita, Perplexity, Venice, Z.ai, and MiniMax.
- Restricted hosted endpoint calls to approved HTTPS hosts on port 443; arbitrary hosts and IP-literal URLs are rejected.
- Explained that the selected API provider receives the API key and conversation content needed for requests.
- Documented endpoint allowlist configuration and residual SSRF risks for custom self-hosted deployments.

## 1.0.0-beta.1 — 2026-09-24

First public beta of Project Espera.

- GitHub sign-in with per-account conversations, projects, Persona, and user-reviewed Memory.
- Mobile-safe OAuth session handoff through the Cloudflare Pages origin.
- BYOK support with browser-memory defaults and optional AES-GCM encrypted account storage.
- Self-service account deletion, including account-owned data and saved encrypted keys.
- Production API authentication by default, write-origin checks, security headers, and an official-provider endpoint allowlist.
- Cloudflare Pages and Workers deployment documentation and a live Demo.

### Beta limits

- GitHub is the only sign-in provider.
- Memory lookup is keyword-based; semantic search, vision, and tool calling are not included.
- The hosted Demo accepts official OpenAI, Anthropic, and Google endpoints. OpenAI-compatible endpoints are available in self-hosted deployments.
- Real Provider requests require the user's own API key and may incur charges from that Provider.
