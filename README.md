# Dama

내 서버의 앱과 MCP를 모으고 연결하는 셀프호스팅 운영 도구입니다. 기존 **Nginx + SSL → Docker 컨테이너** 운영을 자동화하고, 향후 로컬 AI 또는 GPT·Claude를 사용하는 운영 에이전트를 연결하는 것을 목표로 합니다.

현재는 **로컬 개발용 관리 기반 v0.1**입니다. 실제 배포 플랫폼으로 운영할 준비가 된 상태는 아닙니다.

## 설치 파일

macOS와 Windows용 설치 파일을 빌드하고 부팅 자동 시작을 등록할 수 있습니다. [설치 파일 빌드와 사용](docs/installers.md)을 참고하세요.

## 실행

Windows에서 WSL 준비부터 시작하려면 Dama 저장소의 관리자 PowerShell에서 다음 명령을 실행합니다. 기존 인증서 폴더를 입력하면 WSL 2, Dama 전용 Ubuntu, systemd와 Linux 패키지를 준비하고 Dama를 설치·검증합니다. 설치 중 Windows 계정 암호를 한 번 입력해 부팅 작업을 등록합니다. 재부팅이 필요하면 부팅 작업이 설치를 이어가고, 이후에도 로그인 전 WSL과 서비스를 시작하도록 구성합니다. [Windows 자동 설치](docs/windows-wsl-install.md)에 인증서 발급 옵션과 접속 범위를 정리했습니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1
```

새 Linux VM에 운영용으로 설치할 때는 `sudo bash scripts/install-linux-vm.sh --domain apps.example.com`를 사용합니다. 기존 인증서나 Route 53 DNS 검증 발급을 연결하는 옵션은 [Linux VM 설치](docs/windows-vm-startup.md)를 확인하세요.

Node.js 22.11 이상이 필요합니다. 서버·브라우저·테스트 소스는 TypeScript입니다. Dama는 Node.js의 SQLite와 Compose 파일을 읽는 YAML 파서를 사용합니다. Node.js 22의 SQLite 실험적 기능 경고가 표시될 수 있습니다.

```sh
npm ci
npm start
```

npm start는 TypeScript를 먼저 빌드하고 `dist/src/server.js`를 실행합니다. 브라우저에서 http://127.0.0.1:3100 에 접속하세요. 데이터는 `data/dama.sqlite`에 저장됩니다. 빈 데이터로 시작하며 데모 데이터를 자동으로 넣지 않습니다.

```sh
PORT=3200 DAMA_DB=/tmp/dama-dev.sqlite npm start
npm run check  # 서버·브라우저 strict 타입 검사
npm test       # 빌드 후 테스트
npm run dev    # TypeScript 재컴파일 + 서버 재시작 감시
```

인증이 없는 로컬 개발 버전이므로 `127.0.0.1`에서만 수신하고 로컬 Host 및 동일 Origin만 허용합니다. 리버스 프록시로 공개하지 마세요. 관리 API와 워커가 Docker와 Nginx를 조작할 수 있으므로 신뢰하는 사용자만 접근할 수 있게 운영하세요.

## TypeScript 소스와 빌드

- `src/`: 관리 API, SQLite, 입력 검증, Nginx 설정 생성, 배포 계획
- `src/types.ts`: 서버와 화면이 공유하는 프로젝트·서비스·MCP·API 데이터 타입
- `public/app.ts`: 브라우저 화면 로직 (HTML·CSS는 그대로 유지)
- `test/`: TypeScript 통합 테스트
- `scripts/`: 정적 파일 복사와 개발 감시 스크립트

`npm run build`는 서버와 브라우저를 각각 검사·컴파일하고 HTML·CSS를 `dist/public`에 복사합니다. 빌드 결과인 JavaScript는 `dist/` 안에만 생성하며 버전 관리에서 제외합니다. ESM의 `.js` import 확장자는 컴파일 후 Node·브라우저가 읽는 파일 이름입니다. TypeScript 원본을 가리키는 정상적인 작성 방식입니다.

`npm run dev`는 초기 빌드 후 서버와 브라우저 TypeScript 변경을 감시합니다. 서버 출력이 바뀌면 서버를 재시작하고 HTML·CSS 변경도 복사합니다. 브라우저 화면은 수동 새로고침으로 반영합니다. `data/dama.sqlite` 경로와 DB 스키마는 TypeScript 전환으로 바뀌지 않습니다.

미리 빌드한 결과만 실행하려면 저장소 루트에서 `node --experimental-sqlite dist/src/server.js`를 사용합니다. `npm start`, `npm test`, `npm run nginx:config`는 빌드 도구가 설치되어 있어야 합니다.

## 구현된 기능

- 앱 / MCP 서버 프로젝트 등록·목록·삭제
- 모노레포 서비스 등록·편집·삭제: Python, Rust, TypeScript
- 서비스별 Dockerfile·빌드 컨텍스트·포트·접속 경로·상태 확인 설정
- Docker 배포 계획 미리보기와 JSON 다운로드
- 기존 인증서 경로 지정 및 서비스별 Nginx 라우팅 설정 생성
- v1→v2 SQLite 마이그레이션으로 기존 데이터 보존
- 외부 및 직접 배포할 MCP 등록·목록·삭제
- 직접 배포 MCP와 MCP 유형 프로젝트 사이의 참조 검증
- 프로젝트별 MCP 연결·해제 및 향후 실행 정책 저장
- SQLite 영속 저장, 외래 키·중복 제약, 변경 기록
- 반응형 한국어 대시보드, 서버 입력 검증, 로컬 접근 보호

MCP는 Streamable HTTP 연결 메타데이터를 등록합니다. 연결 상태는 항상 **연결 미확인**이며, 연결 테스트·도구 조회·실제 호출은 아직 구현하지 않았습니다. `env:MY_TOKEN`은 향후 사용할 인증 참조 이름일 뿐, 현재 프로세스 환경변수를 읽거나 토큰을 전송하지 않습니다. 실제 토큰을 입력하지 마세요.

연결 정책은 현재 저장되는 설계 정보이며 실행 권한을 집행하지 않습니다. 프로젝트의 `미배포` 표시는 등록 후 Dama가 아직 배포하지 않았다는 뜻입니다. 이미 운영 중인 컨테이너의 상태를 조회한 결과가 아닙니다.

## 프로젝트 시작과 운영

**프로젝트 추가**에서 이름만 입력하거나 Git 저장소를 선택합니다. **설정 → Git 계정**에서 GitHub.com, GitLab.com 또는 Dama의 로컬 Forgejo 계정을 등록하면 여러 프로젝트가 하나의 PAT를 참조합니다. 사용자 정보와 저장소 목록 조회, 코드 읽기 권한이 필요합니다. 조회 가능한 저장소만 표시되며 실제 복제 권한은 저장소마다 다를 수 있습니다. 별도 프로젝트 PAT와 직접 URL 입력도 지원합니다.

- 기존 DB는 처음 열 때 v16으로 갱신됩니다. 적용 전 DB와 같은 경로의 `.git-key` 파일을 함께 백업하세요. 기존 프로젝트 PAT는 자동 통합되지 않습니다. 저장소를 변경하거나 연결 해제하면 해당 프로젝트 전용 PAT도 제거됩니다.
- **프로젝트 → 상세 보기 → 설정**에서 환경별 `APP_` 변수와 MCP 연결을 관리합니다. 변수는 암호화 저장하고 이름만 반환합니다. 해당 환경의 모든 서비스에 다음 실행부터 전달되며, Docker 접근 권한이 있는 운영자와 앱에서는 읽을 수 있습니다. 같은 이름의 앱 변수는 Compose의 값을 덮어씁니다.
- **배포**에서 설치형 파일과 배포 작업을 확인합니다. Git 없는 설치형 버전은 빌드 커밋 SHA를 직접 입력합니다. 웹 서비스 자동 배포에는 계속 Git이 필요합니다.
- 감시 모드 워커가 60초마다 Nginx 경로의 응답 코드와 배포 식별자를 검사합니다. 최근 확인 후 150초가 지나거나 식별자가 다르면 상태 미확인입니다. 실패해 정리된 컨테이너의 원본 로그는 조회할 수 없습니다.
- **이 버전 복구**는 동일한 실행 설정을 쓰는 독립 배포에 한해 이전 로컬 이미지로 새 작업을 등록합니다. 묶음 배포, 관리 데이터 연결, 마이그레이션, 별도 앱 변수가 있는 경우는 지원하지 않습니다. 외부 DB나 파일은 복원되지 않습니다.

## 저장 공간

**설정 → 저장 공간**에서 DB가 있는 디스크와 Docker 전체 사용량을 구분합니다. Docker의 회수 가능량에는 다른 앱도 포함될 수 있습니다. 정리 미리보기는 30일 이상 중지된 전용 컨테이너 중 마운트가 없고 소유권과 배포 이력이 일치하는 독립 배포만 표시합니다. 쓰기 계층 용량에 로그는 포함되지 않습니다. 삭제하면 해당 컨테이너의 로그와 쓰기 계층을 복구할 수 없습니다. 하루 최대 50개를 처리하는 감시 워커의 자동 정리는 기본적으로 꺼져 있습니다. 이미지·빌드 캐시·볼륨은 삭제하지 않습니다.

새 앱의 로그 한도는 기본 10MB 파일 3개이며 설정 변경은 새로 생성하는 컨테이너부터 적용합니다. 상세 보관은 1시간 뒤 절약형으로 돌아가며 그동안 생성한 컨테이너의 한도는 재생성 전까지 유지됩니다. 공용 환경과 Forgejo는 10MB 파일 3개로 고정합니다. 새 Linux VM의 기본 배포 사이트는 전용 logrotate 설정으로 접속 로그 7회, 오류 로그 14회를 순환합니다. 기존 Nginx 설정은 재설치 시 보존됩니다.

## API

| 메서드 | 경로 | 기능 |
|---|---|---|
| GET | `/api/health` | 관리 서버 상태 |
| GET | `/api/state` | 프로젝트·MCP·연결·최근 활동·빌드 대기열 |
| POST | `/api/projects` | 프로젝트 등록 |
| POST | `/api/projects/:id/services` | 서비스 등록 |
| PUT | `/api/services/:id` | 서비스 설정 전체 수정 |
| GET | `/api/services/:id/deployment-plan` | 실행 전 배포 계획 |
| POST | `/api/services/:id/build-jobs` | `commitSha`(40자리)로 빌드 작업 등록 |
| DELETE | `/api/build-jobs/:id` | 대기 중인 빌드 작업 취소 |
| DELETE | `/api/services/:id` | 서비스 삭제 |
| POST | `/api/mcps` | MCP 등록 |
| POST | `/api/projects/:id/bindings` | 프로젝트와 MCP 연결 |
| DELETE | `/api/projects/:id` | 프로젝트 삭제 |
| DELETE | `/api/mcps/:id` | MCP 삭제 |
| DELETE | `/api/bindings/:id` | 연결 해제 |

삭제는 관리 데이터에만 적용됩니다. 프로젝트 또는 MCP를 삭제하면 사용 연결은 함께 해제되며, MCP를 제공하는 프로젝트는 해당 MCP 등록을 먼저 지워야 삭제할 수 있습니다.

서비스 화면의 **배포 계획**에서 프로젝트 브랜치의 최근 커밋을 선택해 빌드 작업을 등록할 수 있습니다. 최신 커밋이 기본으로 선택됩니다. 등록 시점의 커밋 SHA, 저장소와 Docker 빌드 설정을 SQLite에 저장하며, 같은 서비스와 커밋은 한 번만 대기열에 등록됩니다. 대기 중인 작업을 취소할 수 있습니다. 워커가 실행 중이면 등록한 커밋을 배포합니다. GitHub 웹훅은 후속 작업입니다.

## 배포 워커

저장소를 연결한 뒤 **프로젝트 배포**에서 개발·테스트·운영 중 선택할 수 있습니다. Dama가 Compose의 빌드 방법과 실행 순서를 읽고, 선택한 환경에 필요한 데이터 연결을 준비합니다. [프로젝트 배포 사용 방법](docs/deployment-worker.md#프로젝트를-한-번에-배포)

서비스의 **배포 계획**에서 커밋을 선택해 작업을 등록하면 워커가 Git 체크아웃, Docker 빌드·실행, 상태 확인, Nginx 경로 전환을 처리합니다. Nginx include와 기존 인증서를 연결하는 방법은 [배포 워커 실행](docs/deployment-worker.md)을 참고하세요. Windows 부팅 작업은 [WSL 자동 설치](docs/windows-wsl-install.md)에서, Hyper-V 구성은 [Linux VM 자동 시작·복구](docs/windows-vm-startup.md)에서 확인하세요.

- [온라인 서비스 배포 표준 초안](docs/online-service-deployment-standard.md)
- [공용 PostgreSQL·MinIO·Redis 연결 가이드](docs/shared-resources-guide.md)
- [설치형 바이너리 버전관리 설계](docs/installer-release-design.md)

## 다음 단계

1. 소유자 인증·세션, 비밀 저장소와 서버 실행 에이전트
2. 읽기 전용 Docker·Nginx 현황 조회와 기존 앱 가져오기
3. Git 웹훅, 병렬 빌드, 프로젝트 묶음 롤백
4. SSL 수명주기, MCP 연결 검증·도구 조회·인증 연동
5. 운영 데이터 기반 AI 분석, 승인 후 도구 실행, MCP 게이트웨이

상세한 경계, 데이터 모델과 완료 기준은 [설계](docs/architecture.md), [개발 계획](docs/roadmap.md)을 확인하세요.

## 기본 배포 주소와 Nginx 설정

기본 배포 도메인을 입력하면 `https://apps.example.com/<프로젝트 UUID>/` 형태의 주소를 생성합니다. 로컬에서는 **인프라 → Nginx → 기본 배포 도메인**에서 선택적으로 지정합니다. API와 대시보드에서 배포 예정 주소를 확인할 수 있습니다. URL이 표시되어도 실제로 배포된 것은 아닙니다.

Linux 배포 서버에서 사용할 Nginx 설정을 생성할 수 있습니다. 생성기는 stdout으로만 출력하고 서버 설정을 변경하지 않습니다.

```sh
npm run --silent nginx:config -- --bootstrap --domain apps.example.com > /tmp/dama-apps-bootstrap.conf
npm run --silent nginx:config -- deploy/routes.example.json > /tmp/dama-apps.conf
```

예시 UUID·포트·기존 인증서 경로를 실제 값으로 변경하고 사용하세요. 같은 프로젝트 UUID에 서비스 경로를 여러 개 등록할 수 있습니다. 수동으로 생성한 예시 설정은 프로젝트 접두사를 앱에 그대로 전달합니다. 배포 워커는 앱의 상태 확인 응답으로 접두사 처리 방식을 결정합니다. DNS 수동 설정, Certbot 발급·갱신, Docker 포트 조회와 Nginx 적용 방법은 [도메인·HTTPS 운영](docs/domains-and-tls.md)에 정리했습니다.

## 모노레포 사용

[서비스 설정과 배포 계획](docs/monorepo.md), [세 언어 예제](examples/monorepo/README.md)를 참고하세요. 별도 배포 워커에서 Docker 실행과 Nginx 전환을 지원합니다. Git 변경 감지와 웹훅은 후속 작업입니다.

## 오픈소스 공개 준비

아직 라이선스를 선택하거나 공개 저장소에 게시하지 않았습니다. 공개 전에 라이선스·기여 규칙·보안 제보 절차와 지원 범위를 정합니다. 현재 코드에 정식 지원을 암시하는 운영 보장은 없습니다.
