# Espera 2.0 아키텍처

Espera의 대화 기록은 Cloudflare에 저장되고, 구독형 AI CLI는 EC2에서 실행된다. 브라우저를 닫아도 대화방의 진행 상태와 실제 작업의 수명은 각각 AgentLink와 Paseo가 관리한다.

## 메시지 한 건의 경로

1. 웹 앱은 해시 경로로 방을 열고 같은 출처의 /api/에 요청한다. Pages Function이 요청을 espera2-api Worker로 전달한다. 운영 Worker는 GitHub OAuth와 소유자 계정 설정으로 접근을 제한한다.
2. Worker는 D1에서 방의 참여자, 메시지, 설정을 읽는다. 0007_room_settings는 conversations.settings_json에 기본값 {}를 부여하므로 기존 방도 방별 모델 선택 없이 열린다. 방에서 지정한 모델과 추론 단계는 해당 AI의 기본 설정에 우선한다.
3. Durable Object인 AgentLink가 턴을 조율한다. EC2의 agentd가 토큰으로 인증하고 먼저 연 WebSocket을 통해 실행 요청을 받는다. 대화는 chat-exec를 거쳐 espera-chat 계정의 CLI에서 실행된다.
4. 실행 이벤트는 agentd를 통해 돌아온다. 서버는 메시지와 실행 상태를 갱신하고, 열린 브라우저에는 SSE로 진행 상황을 보낸다. 새로고침한 브라우저는 방의 기록을 다시 읽는다.

## 지휘 모드와 실제 작업

지휘자의 응답에서 서버가 delegate 태그를 해석한다. 대상은 지휘자를 제외한 방 참여자이며 같은 라운드에서 한 AI에게 보낸 지시는 합쳐진다. 작업 위임이 꺼진 방에서는 작업 요청도 대화 위임으로 처리한다.

대화 위임은 응답을 방으로 돌려준다. 작업 위임은 EC2의 Paseo에 작업을 만들고 방 메시지와 작업 ID를 연결한다. AgentLink 알람은 60초 간격으로 작업 상태를 조회하며 대기 한도는 3시간이다. 지휘자는 수집한 결과로 다음 라운드를 진행하거나 최종 보고를 작성한다. 라운드 상한은 방 설정에 저장된다.

### Alpha.2의 위임 복구

- 방이 위임을 시작할 때마다 새 `batchId`를 부여한다. 조회나 작업 생성 응답을 받은 시점에 방과 위임 묶음이 여전히 유효한지 확인한다. 작업을 생성 중이거나 승인을 기다리는 동안에는 지휘자를 다시 호출하지 않는다.
- AgentLink의 로컬 SQLite에 `work_creates`와 `work_stops`를 둔다. 두 테이블은 Durable Object가 직접 생성하며 D1 스키마 변경은 없다.
- 작업 카드의 메시지 ID를 생성 전에 저장하고 Paseo 라벨에도 기록한다. 생성 응답을 잃으면 `work.findDelegation`으로 같은 라벨의 작업을 찾아 정리한다. 새 작업을 자동 생성하지 않는다. 정상 조회에서 세 번 찾지 못하면 카드에 수동 확인 안내를 남긴다. 통신 실패는 횟수에 포함하지 않는다.
- 중지 요청과 실제 종료를 구분한다. 요청 수락 후에는 상태만 조회하고, 요청에 실패했을 때는 작업 상태를 먼저 확인한 뒤 다시 시도한다. 확인 간격은 1분에서 최대 15분까지 늘어나며 재연결 시에는 확인을 앞당긴다. 사용자가 같은 작업에 새 지시를 성공적으로 보내면 이전 중지 재시도는 종료한다.
- 대화용 CLI의 취소 응답이 없으면 15초 뒤 알람부터 로컬 대기를 종료한다. 원격 종료가 확인되지 않으면 오류로 기록한다. 별도로 위임한 Paseo 작업은 3시간 대기 기한을 적용하며, 기한이 지나도 원격 종료 확인은 독립적으로 진행한다.
- 지휘 모드에서는 위임 없이 마친 답변 또는 마지막 보고에 한해 기억 후보 추출을 요청한다. 이미 처리한 실행 ID가 다시 전달되면 건너뛴다.

## 실행 계정과 로그인 상태

| EC2 계정 | 역할 | 상태 화면에서의 의미 |
| --- | --- | --- |
| espera-agentd | Worker 연결과 실행 요청 중계 | 데몬 연결 여부 |
| espera-chat | chat-exec를 통한 대화용 CLI 실행 | AI별 대화 로그인 |
| espera | Paseo 작업과 저장소 접근 | AI별 작업 로그인과 GitHub CLI 로그인 |

agentd는 작업 계정의 로그인 상태를 work-status에 묻는다. 이 스크립트는 정해진 네 가지 CLI 검사만 실행한다. 따라서 대화 로그인이 성공해도 작업 로그인이 별도로 필요할 수 있다. 웹 소유자 인증에 쓰는 GitHub OAuth와 EC2에서 저장소에 접근하는 GitHub CLI도 별개다.

## 저장소와 운영 구성

| 구성 요소 | 담당 | 구현 위치 |
| --- | --- | --- |
| espera2-web | 대화·작업·기억·설정 UI, API 프록시 | packages/client, functions/api |
| espera2-api, AgentLink | 인증, 방 API, 위임·중지·알람·이벤트 전달 | packages/server/src/routes, packages/server/src/agents |
| espera2-db | 대화, 메시지, 방 설정 등 관계형 데이터 | packages/server/migrations |
| Workers AI, espera2-memories | 기억 임베딩과 벡터 검색 | packages/server/src/memory, packages/server/wrangler.toml |
| agentd, Paseo | EC2에서 CLI 실행과 작업 관리 | packages/agentd, infra/ec2 |

이번 버전은 D1에 0007을 적용한 후 API를 배포한다. API 배포 전에 scripts/build-agentd-assets.sh를 실행해야 Worker가 새 agentd 번들과 work-status를 제공한다. Pages 배포는 저장소 루트에서 수행해 functions/api도 포함한다. 기존 EC2에서 sudo espera-update를 실행한 뒤 설정의 상태 화면에서 데몬 연결, 대화 로그인, 작업 로그인을 각각 확인한다.

## Alpha.3 브라우저 데모

Vite의 demo 모드에서만 [통신 계층](packages/client/src/services/transport.ts)이 HTTP와 EventSource를 브라우저 내부 요청 처리와 이벤트 구독으로 대체한다. [시나리오](packages/client/src/demo/scenarios.ts)와 승인 결과를 입력으로 사용해 저장된 시작 시각을 기준으로 화면 상태를 복원한다. 실제 작업 복구는 Alpha.2의 서버 경로를 따르며 데모와 저장소를 공유하지 않는다. [설계 근거](docs/adr/0004-browser-demo.md)

## Beta.1 배포 경계

정적 사이트와 단일 HTML은 같은 브라우저 시뮬레이터로 동작한다. 둘 다 제어 서버, EC2, 인증이나 운영 서비스 워커에 의존하지 않는다. [배포본 구성](docs/adr/0006-demo-exports.md)과 [재현 절차](docs/testing/README.md)를 참고한다.
