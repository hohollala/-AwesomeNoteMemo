# NodeMemo 저장과 실행

| Windows 모드 | 실행 | 기본 SQLite 위치 |
| --- | --- | --- |
| 설치형 소스 실행 | stitch_node_note_maker/NodeMemo-installed.cmd | %USERPROFILE%/.NodeMemo/workspace.sqlite3 |
| 포터블형 소스 실행 | stitch_node_note_maker/NodeMemo-portable.cmd | %USERPROFILE%/.NodeMemo/workspace.sqlite3 |

소스 런처는 Python이 필요하며 각각 8768, 8769의 로컬 앱을 기본 브라우저에 연다. Windows에서는 같은 계정의 두 실행 방식이 사용자 홈의 `.NodeMemo`에서 보드와 테마를 공유한다. EXE를 같은 계정의 다른 폴더로 옮겨도 같은 SQLite 파일을 연다.

## 기존 Windows SQLite 이전

0.1.15부터 기존 설치형의 `%LOCALAPPDATA%/NodeMemo/workspace.sqlite3`와 실행 파일 옆의 `data/workspace.sqlite3`를 첫 실행에 가져온다. 프로젝트 `dist`와 `dist/windows-버전` 안에서 실행할 때는 그 배포 폴더의 이전 버전도 확인한다. 이전 포터블이 다른 폴더에 있으면 새 EXE를 그 폴더에 복사해 한 번 실행하면 된다. 이전 파일은 보존하고, 같은 ID의 내용이 다르면 별도 보드로 추가한다.

## 기존 브라우저 보드 이전

기존에 사용한 브라우저 프로필에서 http://127.0.0.1:8765/ 를 열면 SQLite 서비스가 기존 보드를 가져온다. SQLite 기록이 성공하기 전에는 완료로 취급하지 않으며, 이전 브라우저 데이터는 그대로 둔다. 설치형·포터블형 소스 런처와 기존 개발 주소는 같은 사용자 SQLite 파일을 사용한다.

기존 개발 주소를 실행하는 명령은 각각 별도 터미널에서 사용한다.

```powershell
python -m http.server 8765 --bind 127.0.0.1 --directory stitch_node_note_maker
python stitch_node_note_maker/nodememo_app.py --port 8767 --migration-origin
```

기존 주소에서 AI 작업도 사용하려면 별도 터미널에서 `python stitch_node_note_maker/nodememo_ai.py serve`를 실행한다.

SQLite는 보드별 수정 버전을 검사하므로 이전 상태를 가진 다른 탭이 최신 상태를 덮어쓸 수 없다. 예전 .nson·.json 파일은 가져오기에서 열 수 있다. 평소 변경은 SQLite에 기록하며 Markdown 파일 내보내기는 3장에서 제공한다. Android에서는 앱 전용 SQLite에 저장한다.

라이트·다크 모드 선택은 같은 SQLite 파일의 `appearance` 테이블에 저장한다. 설정이 없는 기존 보드에서는 다크 모드로 시작한다.

연결선 스타일은 1장의 `graph.connectionStyle`과 부모 노드별 `childConnectionStyle`로 보드에 저장한다. 기존 보드에서 값이 없으면 곡선을 표시한다. 보드 SQLite 내보내기에도 이 값이 포함된다.

## 보드 한 개를 SQLite 파일로 옮기기

홈의 보드 카드 오른쪽 상단에서 **SQLite 내보내기** 아이콘을 누르면 보드 이름, 노드, 좌표, 연결, 하위 노드 및 Markdown과 첨부가 `.sqlite3` 파일에 담긴다. Windows와 Android의 **보드 가져오기**에서 같은 파일을 열면 새 보드로 추가된다. 파일 크기 한도는 16MiB다.

보드 파일은 앱 내부 데이터베이스와 별도다. 파일의 SQLite `application_id`는 `0x4E4D4244`, `user_version`은 1이다. `board_export`의 번호 순서대로 최대 64KiB BLOB 조각을 이어 UTF-8 `{name, graph}`를 읽고 기존 보드 검증을 거쳐 저장한다.

## 배포 빌드

| 대상 | 산출물 | 저장 위치 |
| --- | --- | --- |
| Windows x64 포터블 | dist/NodeMemo-Portable.exe | %USERPROFILE%/.NodeMemo/workspace.sqlite3 |
| Windows x64 설치형 | dist/NodeMemo-Setup.msi | %USERPROFILE%/.NodeMemo/workspace.sqlite3 |
| Android 태블릿 | dist/NodeMemo-Android.apk | 앱 내부 databases/workspace.sqlite3 |

Windows 패키지는 전용 NodeMemo 창에서 열리며 Microsoft WebView2 Runtime이 필요하다. 빌드에는 PyInstaller, pywebview 6.2.1과 WiX가 필요하다. 다른 PC나 계정으로 보드를 옮길 때는 보드의 SQLite 내보내기·가져오기를 이용할 수 있다. Android APK는 Android 8.0 이상을 대상으로 하며 디버그 키로 서명한다.

```powershell
./packaging/windows/build.ps1
./packaging/android/build.ps1
```
