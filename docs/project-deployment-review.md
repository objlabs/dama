# 프로젝트별 배포 가능 여부와 설치형 버전관리 초안

2026-12-01 기준으로 ObjLabs 로컬 프로젝트와 별도 Git 저장소인 tagong-server를 검토했다. 판정 기준은 Dama 0.1.14다. 실제 테스트는 분리한 Docker 환경에서 진행했다. 운영 서버, Git 원격 저장소, 프로젝트 소스는 수정하지 않았다.

## 우선 확인한 서버 프로젝트

| 프로젝트 | 현재 판정 | 근거와 남은 조건 |
| --- | --- | --- |
| **tagong-server** | 현재 Dama 배포 검증 기준 | 원본 Dockerfile과 `PORT=3003`, `/health`를 사용한다. 이전 테스트에서 Dama가 생성한 실제 Nginx 경로로 상태 확인과 검색 API가 HTTP 200을 반환했다. 운영 Windows 배포는 이 검토에서 실행하지 않았다. |
| **Objet Site** | 컨테이너 실행 확인, 웹 배포에는 주소 처리 필요 | 커밋 `c75da55`로 임시 Dockerfile을 생성해 빌드하고 HTTP 200을 받았다. Dama와 같은 접두사 경로에서 HTML은 200이지만 HTML이 참조한 `/_next/static/…` CSS는 404였다. 접두사를 붙인 CSS 요청은 200이었다. 관리자 기능은 별도 Objet Backend API를 사용한다. 로컬 저장소에는 Git 원격이 설정되어 있지 않다. |
| **Objet Gyeol** | Docker 빌드 성공, 시작 실패 | 커밋 `ac3fea9`의 npm 빌드는 통과했다. 컨테이너에서 Node로 시작하면 `cloudflare:` 모듈을 처리하지 못해 종료 코드 1로 끝났다. 호스팅 런타임과 D1·R2 바인딩을 고려해야 하며, 로컬 저장소에는 Git 원격이 설정되어 있지 않다. |
| **Objet Backend** | 설정 후 배포 후보 | Rust Dockerfile과 `/health/ready`가 있다. 기본 이미지 대상은 Control API이고, Artifact Delivery는 별도 빌드 대상이다. Control API는 PostgreSQL이 필요하고, 아티팩트 기능을 사용하면 객체 저장소가 필요하다. 현재 로컬 Git에는 첫 커밋과 원격이 없다. |
| **ObjLabs 소개 사이트** | 서비스별 배포 후보 | 웹과 Rust API에 각각 Dockerfile이 있다. Compose에서 웹, API, PostgreSQL을 분리한다. API는 `/health`가 있다. 프로덕션 빌드와 실제 의존성 연결은 확인 전이다. |
| **Mac Service** | Compose 단위 검토 | 웹, 관리자, API, 백그라운드 워커가 있다. PostgreSQL, Redis, 마이그레이션 작업이 필요하다. API 상태 경로는 `/v1/health`다. 현재 Dama가 개별 HTTP 컨테이너 하나를 배포하는 방식으로 전체 구성을 실행하기 어렵다. |
| **DocFlow** | 서비스별 빌드 후보 | Rust API와 Python 워커의 Dockerfile이 있고 웹은 npm 워크스페이스다. PostgreSQL, Redis, MinIO가 있다. 웹·API·워커를 한 프로젝트의 서비스로 연결하는 방식이 필요하다. |
| **Justice League** | 자동 빌드 후보, DB 준비 필요 | npm 잠금 파일과 Next.js 시작 명령, `/api/health`가 있다. PostgreSQL의 `DATABASE_URL`이 없으면 코드가 오류를 발생시킨다. 현재 폴더에는 독립 Git 저장소가 없다. |
| **ObjetLens AI Gateway** | Python 런타임 후보 | `pyproject.toml`에 FastAPI·Uvicorn을 정의했고 `/health/ready`가 있다. 현재 Dama의 Python 자동 생성은 `requirements.txt`와 `Procfile`을 사용하므로 그 프로필로 바로 처리되지 않는다. iOS 앱은 별도 설치형이다. |
| **PACKS Arcade** | 정적 사이트 후보 | 정적 웹 산출물을 확인했다. 정적 사이트 배포 프로필이 필요하다. 현재 로컬 Git에 첫 커밋과 원격이 없다. |
| **Dama** | 현재 설치형 방식 유지 | 표준 npm 빌드가 있어도 서버가 관리용 루프백 주소에서만 수신한다. Windows/macOS 전용 설치 파일을 빌드하는 경로가 별도로 있다. |

## 나머지 로컬 프로젝트

| 형태 | 프로젝트 | 확인한 배포 단위 |
| --- | --- | --- |
| 설치형 | ObjetHub(`objet-platform`), ObjetDesk, Objet AI Runtime, HelloWorld, Pulse Desktop, Objet Clock, ORB, Lilt | 데스크톱·모바일 빌드 또는 기기 런타임 단위. ObjetHub에는 Tauri 업데이터 설정이 있다. |
| 여러 형태 혼합 | Objet Tools, `objet`, Objet Square, Oneday, Pulse, Stock Trading App | 웹, API, 워커 또는 설치형 앱이 같은 저장소에 있다. 빌드할 서비스와 공용 패키지 범위를 가려야 한다. |
| 소스 추가 확인 | Lucky Invest, Panda, GiftLotto, `tax/sources/kb-tax` | 개발 실행용 구성, 개인 연구 코드 또는 별도 워크스페이스다. 운영용 실행 대상이나 조건은 확인 전이다. |
| 라이브러리·도구 또는 산출물 미확인 | mbtix, trace, objlabs-cli, mac-util, objet-db, Volt Dash, vvc | 라이브러리, CLI, 로컬 도구 또는 문서다. 독립 운영용 서버나 설치 파일은 이번 범위에서 확인하지 않았다. |

별도 사진 갤러리 웹 저장소는 이번 로컬 검색에서 식별하지 못했다. ObjetLens iOS의 갤러리 화면만 확인했다.

## 설치형 프로젝트의 첫 버전관리 범위

설치 파일을 이미 빌드한 뒤 Dama에 등록한다. 필수 입력은 **버전, 실제 빌드에 사용한 커밋, 바이너리**다. 연결된 저장소가 있으면 커밋을 선택할 수 있게 하고, 없으면 SHA를 입력한다. Dama가 파일의 SHA-256과 크기를 계산하고, 파일명으로 OS와 아키텍처를 판단할 수 있으면 기본값을 채운다. 서명·공증 결과는 확인된 경우에만 기록한다.

버전 이력에서 배포 파일을 다시 받을 수 있어야 한다. 같은 버전·OS·아키텍처에 이미 등록한 파일은 덮어쓰지 않는다. 새 빌드를 배포하려면 새 버전을 등록한다. 전용 Mac 없이도 이 범위는 운영할 수 있다. macOS 자동 빌드는 나중에 macOS 빌드 환경과 연결한다.

## 표준화할 때 먼저 비교할 사례

**타공 API, Objet Site, Objet Backend, ObjetHub**를 대표 사례로 둔다. 각각 단일 HTTP 컨테이너, 브라우저 자산 경로가 있는 웹, DB·객체 저장소 의존성이 있는 API, OS별 설치 파일을 보여준다. 공통으로 남길 데이터는 소스 버전과 결과물이다. 포트·상태 확인·DB 연결과 OS·파일 해시·서명 결과는 해당 프로젝트에서만 필요하다. AI 연동 전에는 자동으로 찾은 값과 사용자가 확인해야 할 값을 화면에서 구분한다.

[온라인 서비스 배포 표준](online-service-deployment-standard.md), [공용 자원 연결 가이드](shared-resources-guide.md), [설치형 바이너리 버전관리 설계](installer-release-design.md)에 검토 결과를 반영했다.
