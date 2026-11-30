# AI응용SW과 프로젝트 갤러리 (proMan)

분당융합기술교육원 **AI응용소프트웨어과** 학생들이 기수별(예: 26년 1기, 26년 2기 — 1년 2기수) 프로젝트를 자유롭게 등록하고, 서로의 프로젝트를 검색·참고할 수 있는 웹 도구입니다.

- **회원가입 없이 등록**: 기수 → 등록명(이름/별명) → 깃허브 저장소 또는 깃허브 페이지 주소 → 분야 → 요약 → 비밀번호(수정·삭제용)
- **README 자동 표시**: 등록한 저장소의 `README.md`를 가져와 보여 주고, 상대 링크·이미지는 GitHub 주소로 연결
- **웹페이지 미리보기**: 깃허브 페이지가 있으면 바로 열거나 화면 안에서 미리보기
- **Claude AI 분석**: 서버에 연결된 Claude CLI가 README·파일 구성·웹페이지를 읽고 "어떤 프로그램인지 / 주요 기능 / 사용 기술 / 실행 방법 / 참고 포인트"를 자동 정리
- **검색·정렬**: 이름·별명·프로젝트명·기술로 검색, 기수/분야 필터, 이름순·분야순·기수순·등록순 정렬
- **관리자 메뉴**: 기본 비밀번호 `1234`(변경 가능), Claude CLI 연결 상태 확인·테스트, 자동 분석 켜기/끄기, 재분석, 모든 프로젝트 수정·삭제
- **서버 꺼짐 안내**: 서버가 실행 중이 아니면 "서버가 켜져 있지 않습니다" 안내를 표시하고, 10초마다 자동 재연결

## 구성

```
server/        Node.js(Express) API 서버 — 로컬 컴퓨터에서 실행
  index.js     API·정적 파일 제공
  github.js    GitHub 저장소/README/Pages 정보 수집
  analyzer.js  Claude CLI 분석 대기열
  db.js        SQLite 저장소 (Node 내장 node:sqlite, data/proman.db)
docs/          웹 화면 (GitHub Pages로도 배포되는 정적 파일)
start.bat      Windows에서 더블클릭으로 서버 실행
```

## 서버 실행 (관리자 PC)

필요: **Node.js 22.13 이상**(권장 24), 분석 기능을 쓰려면 **Claude Code CLI**(`claude`)가 설치·로그인되어 있어야 합니다.

```powershell
npm install
npm start
```

또는 `start.bat`을 더블클릭합니다. 실행되면 콘솔에 접속 주소가 표시됩니다.

```
이 컴퓨터:      http://localhost:3000
같은 네트워크:  http://192.168.x.x:3000
```

- 서버가 켜질 때 `claude` CLI를 자동으로 찾아 연결합니다. 연결되지 않았다면 터미널에서 `claude`를 한 번 실행해 로그인한 뒤 관리자 페이지의 **연결 다시 확인**을 누르세요(1분마다 자동 재확인).
- 학생이 프로젝트를 등록하면 대기열에 들어가 순서대로 분석되고, 완료되면 목록과 상세 화면에 요약이 표시됩니다.
- 환경 변수
  - `PORT` (기본 3000), `HOST` (기본 0.0.0.0)
  - `GITHUB_TOKEN` — GitHub API 한도(비인증 시간당 60회)를 늘리고 싶을 때 (권한 없는 토큰이면 충분)
  - `PROMAN_DATA` — 데이터 폴더 위치 (기본 `data/`)

## 학생 접속 방법

| 방법 | 주소 | 비고 |
| --- | --- | --- |
| 같은 교실/네트워크 | `http://서버PC_IP:3000` | 가장 간단. Windows 방화벽에서 포트 허용 필요 |
| GitHub Pages | https://samcho93.github.io/proMan/ | 화면은 항상 열림. 서버 주소는 오른쪽 위 **서버 상태** 버튼에서 설정 |

GitHub Pages(https)에서 서버(http)로 연결할 때 브라우저 보안 정책상 **`http://localhost` 또는 `https` 주소만** 연결됩니다.
외부에서 접속하게 하려면 서버 PC에서 https 터널을 열고 그 주소를 사용하세요. 예:

```powershell
cloudflared tunnel --url http://localhost:3000
```

표시된 `https://xxxx.trycloudflare.com` 주소를 학생에게 `https://samcho93.github.io/proMan/?server=https://xxxx.trycloudflare.com` 형태로 공유하면 자동으로 설정됩니다.
서버에 연결할 수 없으면 화면에 **"서버가 켜져 있지 않습니다"** 가 표시됩니다.

## 데이터와 보안

- 데이터는 `data/proman.db`(SQLite)에 저장되며 Git에 올라가지 않습니다. 백업은 이 파일을 복사하면 됩니다.
- 프로젝트 비밀번호와 관리자 비밀번호는 scrypt로 해시하여 저장합니다.
- 등록 주소는 `github.com/아이디/저장소` 또는 `아이디.github.io` 형식만 허용합니다(공개 저장소).
- README 내용은 Claude에게 "분석 자료"로만 전달되며, Claude는 빈 작업 폴더(`data/claude-work`)에서 실행됩니다.
