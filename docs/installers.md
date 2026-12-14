# Dama 설치 파일

## 0.2.0 업그레이드 설계

목표는 같은 설치 파일을 다시 실행해 프로젝트, Git 인증 키, 도메인과 운영 설정을 이어 쓰는 것이다. 초기화는 Windows에서 명시적으로 선택한 경우에만 수행한다. 불완전한 기존 설치는 새 설치로 덮지 않는다.

- Linux와 WSL은 빌드와 인증서를 먼저 검사하고 기존 서비스를 정지한 뒤 전용 백업에 SQLite와 부속 파일, 설정, 라우팅 파일, 이전 릴리스 경로를 보관한다. 전환 검증 중에는 API 변경과 신규 배포를 보류한다. 실패하면 설치 스크립트가 이전 링크와 상태를 복구한다. 기존 사용자 설정은 그대로 둔다.
- 워커는 별도 DB 테이블 없이 부팅 복구 후 실행 ID를 기록한다. 설치기와 WSL은 현재 systemd 실행 ID와 활성 상태를 함께 검사한다. 개별 앱 장애는 상태에 반영하고 Docker 자체나 Nginx 장애는 전환을 중단한다. 신규 배포와 전환 직전 정상인 경로를 검증한다.
- macOS는 패키지 복사 전에 앱과 시작 설정, 사용자 데이터베이스를 보존한다. 설치 후 기동 검사 실패 시 이전 파일과 실행 상태를 복구한다. 서비스 비활성화 설정을 존중한다.
- 자동 복원 범위는 설치 스크립트가 처리할 수 있는 실패다. 전원 차단, 패키지 복사 중단, 외부 시스템 변경은 자동 복구를 보장하지 않는다. 백업에는 인증 정보가 포함되므로 접근을 제한하고 복구 확인 후 관리자가 보존 여부를 결정한다.

### 적용과 복구 범위

- Linux에서는 기존 VM에서 `sudo bash scripts/install-linux-vm.sh`를 실행한다. `--reinstall`도 지원한다. `/opt/dama/current`, 기본 DB, 환경 파일 중 일부만 존재하면 중단한다. 다른 도메인을 전달한 경우 환경 파일과 일치하는지 먼저 확인한다.
- Linux·WSL 백업은 `/var/backups/dama/upgrade.*`에 남는다. `previous-release`는 이전 릴리스 경로, `active`는 실행 중이던 Dama 서비스 목록이다. DB와 키, 라우팅 파일은 원본 경로 구조대로 저장한다. Docker 볼륨, 외부 DB, 인증서 원본, Windows 작업 스케줄러 상태는 백업에 포함되지 않는다. Windows의 전체 WSL 백업은 새로 설치 옵션에서만 수행한다.
- macOS 백업은 `/var/db/dama-upgrade.*`에 남는다. `Dama.app`, `service.plist`와 기존 SQLite 관련 파일이 복구 대상이다. 기존 서비스가 비활성화된 경우 다음 시작까지 DB 이전과 기동 확인을 보류한다.
- Linux·WSL에서 `sudo bash scripts/start-wsl-services.sh --worker-ready`는 현재 워커의 부팅 복구 완료 여부를 검사한다. 개별 컨테이너 검증 실패 시 해당 경로를 제외하고 유휴 시 약 1분 간격으로 재검사한다. 변동이 없으면 Nginx를 다시 불러오지 않는다.
- 설치 중단 후 `/var/run/dama-upgrade`가 남아 있다면 설치 프로세스와 백업을 먼저 확인한다. 진행 중인 설치가 없는지 확인한 다음 서비스를 중지하고 해당 백업과 같은 버전의 앱, DB·WAL·SHM·키 및 경로 구성을 한 세트로 복원한다. 이전 실행 상태와 파일 소유권을 확인한 뒤 보류 표시를 해제하고 서비스를 다시 시작한다. 새 DB에 구버전 앱만 연결하지 않는다. WSL 내부 전환이 끝난 후 Windows 파일 복사나 작업 등록이 실패하면 설치 로그를 확인하고 같은 버전으로 재시도한다.

Dama의 서버, 관리 화면과 설치 도구는 같은 저장소에서 배포한다. 설치판과 소스 실행판은 동일한 대시보드를 사용한다.

빌드한 파일은 Dama의 **프로젝트 → 설치형 버전**에서 등록하고 공개한다. 같은 버전에 Windows 및 macOS 파일을 추가할 수 있으며, 이전 공개 버전은 이력에서 내려받을 수 있다. [설치형 바이너리 버전관리](installer-release-design.md)에 등록과 보존 방식을 정리했다.

외부 다운로드를 제공하려면 운영 서버의 기본 배포 도메인과 HTTPS를 준비하고, 공개한 버전에서 **외부 공유 켜기**를 누른 뒤 파일별 **공개 링크 복사**를 사용한다. 운영 Linux·WSL 설치에서는 배포 워커가 `/downloads/` 경로를 적용한다. macOS에서 별도 운영 Nginx를 사용한다면 해당 HTTPS 도메인에 다운로드 경로를 구성해야 한다. `npm run nginx:config`로 생성한 설정은 같은 호스트의 Dama 기본 포트 `3100`을 사용한다. [기본 배포 도메인 설정](domains-and-tls.md)

## 설치 파일 만들기

저장소 루트에서 Node.js와 npm으로 의존성을 준비한 뒤 빌드한다.

```sh
npm ci
npm test
npm run build:installers -- macos
npm run build:installers -- windows
```

출력 위치는 `dist/installers/`이며 설치 파일마다 SHA-256 파일을 생성한다. macOS 패키지는 현재 Node.js 실행 파일과 라이선스를 포함한다. Apple Silicon과 Intel 패키지는 각 아키텍처의 Node.js로 빌드한다. Node.js 위치를 바꾸려면 `MAC_NODE_BINARY`와 `MAC_NODE_LICENSE`를 지정한다. Windows Setup 빌드는 로컬 NSIS를 우선 사용하며, 없으면 임시 Docker 컨테이너에서 컴파일한다.

macOS는 같은 팀의 Developer ID Application과 Developer ID Installer를 각각 `MAC_APP_SIGN_IDENTITY`, `MAC_INSTALLER_SIGN_IDENTITY`에 지정한 뒤 `npm run build:installers -- macos`로 서명한다. 내장 Node와 앱은 `codesign`, PKG는 `pkgutil --check-signature`로 확인한다. Apple 공증까지 진행할 때만 `MAC_NOTARY_PROFILE`을 지정한다. 이 경우 빌드가 Apple에 패키지를 전송하고 승인 후 공증 티켓을 첨부·검증한다.

Windows Setup은 코드 서명 없이 배포한다. 두 플랫폼 모두 최종 파일과 함께 생성된 SHA-256 체크섬을 확인한다.

## macOS

`.pkg`를 설치하면 `/Applications/Dama.app`과 시스템 LaunchDaemon이 등록된다. 서버는 설치에 사용한 로그인 계정의 권한으로 실행되며 macOS 부팅 시 시작한다. Dama 앱은 로컬 관리 화면 열기, 상태 확인, 서버 시작·중지, 데이터 폴더 열기와 제거를 제공한다. 시작과 중지는 다음 부팅의 자동 시작에도 적용된다. Docker Desktop의 시작은 사용자 로그인에 의존한다. Dama가 올린 Docker 컨테이너의 수명은 Docker가 관리한다.

관리 화면은 `http://127.0.0.1:3100/`이다. 이전에 저장소에서 실행한 로컬 개발 서버가 이 포트를 사용한다면 종료한 뒤 설치판을 시작한다. 기본 데이터 폴더는 `~/Library/Application Support/Dama/data`이며, 업데이트와 프로그램 제거 후에도 보존된다.

설치판으로 처음 옮길 때 기존 DB·PAT·Nginx 데이터를 같은 위치에서 사용하려면 첫 설치 전에 위 데이터 경로에 원래 폴더를 가리키는 심볼릭 링크를 만든다. 기존 서버를 종료한 후 실행한다.

```sh
mkdir -p "$HOME/Library/Application Support/Dama"
ln -s "/absolute/path/to/existing/dama/data" "$HOME/Library/Application Support/Dama/data"
```

이미 설치판의 데이터 폴더가 있다면 기존 데이터를 백업한 뒤 사용할 폴더를 선택한다. Nginx나 Forgejo가 사용 중인 데이터 경로는 Docker에서도 접근할 수 있어야 한다.

## Windows 서버

관리자 계정으로 `Setup.exe`를 실행하고 배포 도메인, 인증서 경로와 Windows 계정 암호를 입력한다. WSL을 처음 설치하는 장비는 재부팅 후 부팅 작업이 설치를 이어간다. 설치 파일에 들어 있는 Dama 빌드를 사용한다. 기존 Windows 서버 설치의 인증서·네트워크 요구 사항은 [Windows 설치 절차](windows-wsl-install.md)를 따른다.

시작 메뉴의 **Dama**에서 상태, 관리 화면, 시작·중지, 설치 복구, WSL 저장 경로 이동에 접근한다. **Uninstall Dama**는 Windows 프로그램과 자동 시작 작업을 제거하고 WSL 데이터를 보존한다. Setup이 기존 설치나 보존된 데이터를 발견하면 **데이터를 유지하며 업그레이드**하거나 **기존 데이터를 백업한 뒤 새로 설치**할 수 있다. [Windows 재설치 절차](windows-wsl-install.md#기존-dama-다시-설치)
