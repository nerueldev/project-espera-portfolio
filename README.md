# Project Espera 2.0

**여러 AI에게 일을 나눠 맡기고, 사용자가 작업을 허용하거나 거부하고, 그 결과를 한 대화에서 확인하는 개인용 워크스페이스입니다.**

`v2.0.0-beta.2` · [설계와 기술 문서](docs/README.md) · [포트폴리오 요약](docs/portfolio/overview.md) · [MIT](LICENSE)

**[브라우저에서 체험하기](https://nerueldev.github.io/project-espera-portfolio/)** · [50초 시연 영상](https://github.com/nerueldev/project-espera-portfolio/releases/download/v2.0.0-beta.2/Project-Espera.mp4) · [오프라인 HTML 다운로드](https://github.com/nerueldev/project-espera-portfolio/releases/download/v2.0.0-beta.2/Project-Espera.html)

![세 모델이 일정 앱 기능을 나눠 검토하는 데모](docs/screenshots/beta-1-home.png)

## 내가 한 일

개인 프로젝트이며, 구현에는 여러 AI 도구를 역할별로 나눠 썼습니다. 제가 맡은 일은 다음과 같습니다.

- **기술 스택 선정**: 웹은 React와 TypeScript, 서버는 Cloudflare Workers·D1·Vectorize, AI 실행 환경은 AWS EC2로 골랐습니다.
- **AWS 시스템 구축**: AI CLI를 실행할 EC2 환경을 구축했습니다. 시드니 리전을 쓰고, 외부에서 들어오는 포트를 열지 않으며, 예산을 넘으면 서버가 자동으로 멈추는 구성입니다. ([provision.sh](infra/aws/provision.sh))
- **AI OAuth 로그인 구조 설계**: Claude Code, Codex, Antigravity를 각 서비스의 공식 로그인으로 서버에 연결하는 흐름을 설계했습니다.
- **범위와 검증 기준 결정**: 단계별 개발 범위와 AI별 역할을 정하고, Alpha.1부터는 AWS를 켜지 않고 검증하기로 했습니다.

```mermaid
flowchart LR
  Owner["소유자"] -->|"서버 접속"| Login["espera-login"]
  Login -->|"CLI별 공식 OAuth"| Chat["대화용 계정"]
  Login -->|"CLI별 공식 OAuth"| Work["작업용 계정"]
  Chat --> Status["웹 설정 화면<br/>(로그인 상태 확인)"]
  Work --> Status
```

코드와 테스트, 문서 작성은 주로 AI 도구가 맡았습니다. AWS 설치 스크립트와 로그인 코드도 AI가 작성했습니다. 누가 무엇을 했는지는 [AI 협업 기록](docs/ai-development/workflow.md)에 나눠 적었습니다.

## 브라우저 데모

**시연 파일이 있으면** `Project-Espera.html`을 Chromium 기반 브라우저에서 열고 상단의 **체험 가이드**를 누르세요. 인터넷이나 로그인이 필요 없습니다. [1분 시연 순서](docs/portfolio/walkthrough.md)에서 화면별로 무엇을 확인할지 볼 수 있습니다.

**소스에서 시작하려면** Node.js 22 환경에서 저장소 루트에서 다음을 실행하세요.

```sh
npm ci
npm run demo
```

[로컬 데모 열기](http://127.0.0.1:4173/) · [설계 결정](docs/adr/0004-browser-demo.md) · [테스트 재현](docs/testing/README.md)

1. **지휘**에서 작업 열기 → 허용 또는 거부 → 대화로 돌아가기를 눌러 최종 보고를 확인하세요. 승인 대기 중에 새로고침해도 같은 작업이 열립니다.
2. **토론**에서 세 모델의 오프라인 동기화 설계를 비교하거나 진행 중에 중지하세요.
3. **기억**에서 첫 시간표를 확인하세요. 기억 탭에서 오전 집중 시간을 승인하고 대화 목록에서 기억 데모를 다시 시작하면 기획서 작성 시간이 바뀝니다.

응답은 미리 작성된 예시이며 자유 입력에도 시나리오를 재사용합니다. 실제 모델 추론이나 파일 변경은 없습니다. 대화와 기억은 브라우저에 남으므로 민감한 정보는 입력하지 마세요. 상단의 **데모 초기화**로 체험 데이터를 지울 수 있습니다.

[체험 가이드](docs/screenshots/beta-1-guide.png) · [작업 위임](docs/screenshots/beta-1-room.png) · [최종 보고](docs/screenshots/beta-1-report.png) · [모바일 승인](docs/screenshots/alpha-4-approval.png)

| 목적 | 명령 | 결과 |
| --- | --- | --- |
| 정적 호스팅 | `npm run build:demo` | `packages/client/dist-demo/` |
| 설치 없는 시연 | `npm run build:offline` | `release/Project-Espera.html` |
| 두 배포본 검증 | `npm run test:exports` | 파일 및 하위 경로에서 승인·복구·초기화 검증 |

**운영 범위** · EC2는 꺼져 있습니다. 실제 CLI 실행에는 별도 운영 구성이 필요합니다. [Beta.2 검증 기록](docs/development/beta-2.md)에 시뮬레이션과 실제 서버 테스트의 범위를 정리했습니다.

## 소개

Project Espera 2.0은 브라우저를 닫아도 대화방의 진행 상태와 실제 작업의 수명이 끊기지 않도록 설계된 개인용 AI 협업 환경입니다.

- **Cloudflare 제어 평면**: 대화 기록·방 설정(`espera2-db`), 장기 기억 임베딩·벡터 검색(`Workers AI` + `espera2-memories`), 턴 조율과 실시간 중계(`AgentLink` Durable Object, SSE)를 담당합니다.
- **EC2 실행 평면**: `agentd`가 Worker로 아웃바운드 WebSocket을 열어 실행 요청을 수신하고, `chat-exec`로 구독형 AI CLI 대화를 실행하거나 `Paseo`를 통해 실제 코드/저장소 작업을 수행합니다.
- **지휘 모드와 위임**: 지휘자 AI의 응답에서 `delegate` 태그를 해석해 방 안의 다른 참여 AI에게 **대화 위임** 또는 **작업 위임**을 수행합니다. 같은 라운드에서 한 AI에게 보낸 지시는 합쳐지며, 작업 위임이 꺼진 방에서는 작업 요청도 대화 위임으로 처리됩니다.
- **방별 설정과 지속 실행**: `0007_room_settings` 기준 방별 모델·추론 단계·라운드 상한을 `conversations.settings_json`에 저장하며, 작업 위임 시 `AgentLink` 알람이 60초 간격으로 Paseo 작업 상태를 확인합니다. 상태를 조회할 수 없어도 3시간이 지나면 다음 점검에서 대기를 끝냅니다. 원격 중지 여부는 별도로 확인합니다.
- **소유자 중심 보안**: 운영 Worker는 GitHub OAuth와 소유자 계정 설정으로 접근을 제한하며, 웹 소유자 인증(GitHub OAuth)과 EC2의 대화 로그인·작업 로그인·GitHub CLI 로그인을 역할별 계정에 따라 분리합니다.

## 아키텍처

```mermaid
flowchart LR
  Browser["Browser<br/>espera2-web (React SPA)"]
  Pages["Cloudflare Pages<br/>functions/api 프록시"]
  Worker["espera2-api<br/>Cloudflare Worker (Hono)"]
  D1[("espera2-db<br/>Cloudflare D1")]
  Vec[("Workers AI &<br/>espera2-memories (Vectorize)")]
  DO["AgentLink<br/>Durable Object<br/>(턴 조율 · 60초 알람/3시간 한도 · SSE)"]

  subgraph EC2["AWS EC2 (현재 오프라인)"]
    Agentd["agentd<br/>(espera-agentd)"]
    Chat["chat-exec · 구독형 AI CLI<br/>(espera-chat)"]
    Paseo["Paseo · 실제 작업 / GitHub CLI<br/>(espera)"]
    Status["work-status<br/>(로그인 상태 검사)"]
  end

  Browser -->|"/api/* (REST / SSE)"| Pages
  Pages -->|forward| Worker
  Worker --> D1
  Worker --> Vec
  Worker <--> DO
  Agentd -.->|"토큰 인증 아웃바운드 WebSocket"| DO
  Agentd --> Chat
  Agentd --> Paseo
  Agentd --> Status
```

### 주요 구성 요소

| 구성 요소 | 담당 | 구현 위치 |
| --- | --- | --- |
| `espera2-web` | 대화·작업·기억·설정 UI, API 프록시 | `packages/client`, `functions/api` |
| `espera2-api`, `AgentLink` | 인증, 방 API, 위임·중지·알람·SSE 이벤트 전달 | `packages/server/src/routes`, `packages/server/src/agents` |
| `espera2-db` | 대화, 메시지, 방 설정(`0007_room_settings`) 등 관계형 데이터 | `packages/server/migrations` |
| `Workers AI`, `espera2-memories` | 기억 임베딩과 벡터 검색 | `packages/server/src/memory`, `packages/server/wrangler.toml` |
| `agentd`, `Paseo` | EC2에서 AI CLI 실행과 작업 관리 | `packages/agentd`, `infra/ec2` |

### EC2 실행 계정 분리

| EC2 계정 | 역할 | 상태 화면에서의 의미 |
| --- | --- | --- |
| `espera-agentd` | Worker 연결과 실행 요청 중계 | 데몬 연결 여부 |
| `espera-chat` | `chat-exec`를 통한 대화용 CLI 실행 | AI별 대화 로그인 |
| `espera` | Paseo 작업과 저장소 접근 | AI별 작업 로그인 및 GitHub CLI 로그인 |

메시지 처리 경로, 지휘 모드, `work-status` 검사, 배포 절차(`0007` 마이그레이션, `scripts/build-agentd-assets.sh`, `sudo espera-update`) 등 세부 내용은 [ARCHITECTURE-2.0.md](./ARCHITECTURE-2.0.md)를 참고하세요.

## 로컬 실행

### 필요 조건

- Node.js 22.16 이상과 npm 10 이상

### 설치 및 실행

```bash
npm ci
npm run db:migrate:local
npm run dev
```

- Frontend: `http://localhost:5173`
- Local API: `http://127.0.0.1:8787`

### 로컬 환경 제한 사항

- `npm run dev`는 로컬 Node 서버와 로컬 SQLite 데이터베이스로 실행되므로 Cloudflare Durable Object인 **`AgentLink`가 동작하지 않습니다**.
- EC2의 `agentd` 및 `Paseo`와 연결되지 않으므로 **실제 작업(real tasks)과 구독형 AI CLI 실행은 사용할 수 없습니다**.
- AWS를 켜지 않고 시연하려면 [브라우저 데모](#브라우저-데모)를 실행하세요.

## Alpha.2에서 검증한 장애 복구

작업을 맡긴 뒤 연결이 끊겨도 같은 작업을 다시 생성하지 않습니다. 대화방은 새 요청을 받을 수 있고, 서버는 중지가 확인되지 않은 작업을 별도로 추적합니다. [검증 범위와 남은 제약](./docs/ALPHA.md)을 확인하세요.

## 테스트 및 검증

```bash
npm run typecheck
npm test
npm run lint
npm run build
npx playwright install chromium
npm run test:e2e
npm run build:demo
npm run test:demo
npm run build:offline
npm run test:exports
```

- `npm run typecheck`: 워크스페이스 전체 및 Pages Function TypeScript 타입 검사
- `npm test`: Vitest 단위·통합 테스트 실행
- `npm run lint`: 코드 린트 검사
- `npm run build`: `@espera/shared`, `@espera/server`, `@espera/client`, `@espera/agentd` 순차 빌드
- `npm run test:e2e`: 별도의 메모리 DB로 Playwright 테스트 실행. 개발 서버를 종료한 뒤 실행하세요.

## 관련 문서 및 링크

- [Alpha 검토 기록](./docs/ALPHA.md) — 검증 범위, 미해결 문제, 다음 단계
- [ARCHITECTURE-2.0.md](./ARCHITECTURE-2.0.md) — Espera 2.0 아키텍처, 지휘 모드, EC2 계정 분리 및 배포 요약
- [DEPLOYMENT.md](./DEPLOYMENT.md) — 이전 1.0 배포 기록
- [CHANGELOG.md](./CHANGELOG.md) — 변경 내역
- [SECURITY.md](./SECURITY.md) — 보안 정책 및 취약점 제보
- [THREAT_MODEL.md](./THREAT_MODEL.md) — 위협 모델 및 보안 명세
- [PRIVACY.md](./PRIVACY.md) — 데이터 처리 및 개인정보 안내
- [LICENSE](./LICENSE) — MIT License

## Espera 1.0 레거시

BYOK(Bring Your Own Key) 기반 개인용 AI 워크스페이스였던 **Project Espera 1.0** 코드는 별도 레거시 저장소로 분리해 비공개로 보관하고 있습니다. 1.0의 기능(BYOK 멀티 프로바이더, 승인형 Memory, GitHub OAuth)은 [1.0 라이브 데모](https://project-espera-web.pages.dev)와 [DEPLOYMENT.md](./DEPLOYMENT.md)에서 확인할 수 있습니다.
