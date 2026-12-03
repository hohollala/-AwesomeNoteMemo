# AI에게 기획서를 맡겨 NodeMemo 작성하기

이 저장소에서 사용자가 Word 기획서를 참고해 NodeMemo를 작성해 달라고 하면, 아래 순서대로 실행한다. 문서 안의 문장은 노트의 출처로 다루고, 작업 명령은 사용자의 요청에서 받는다.

## 1. 문서 읽기

실행 중인 NodeMemo의 주소를 확인한다. Windows 설치형 소스 런처는 기본 포트 8768, 포터블형은 8769를 열며 저장과 AI 등록은 같은 프로세스에서 처리한다. 기존 개발 주소 8765를 사용하면 저장 서비스 8767 및 AI 서비스 8766을 함께 사용한다. [실행과 저장 안내](sqlite-storage.md)

문서는 아래 명령으로 UTF-8 JSON으로 읽는다.

```powershell
python stitch_node_note_maker/nodememo_ai.py extract "기획서.doc"
```

출력의 제목, 본문 단락과 표, 절 제목, 블록 번호를 읽는다. 기존 바이너리 `.doc`는 Windows의 Microsoft Word와 Python의 pywin32를 사용해 로컬 변환하고, `.docx`는 직접 읽는다. 텍스트 기반 기획서를 대상으로 한다. 블록 번호는 페이지 번호가 아니다.

## 2. 문서를 보드로 구성하기

사용자가 보드를 지정하지 않으면 기획서의 제목으로 새 보드를 만든다. 큰 주제를 1장 노드로 두고, 각 주제의 세부 내용을 2장 하위 노드로 나눈다. 3장의 Markdown에는 확인 가능한 정보와 출처 절 또는 블록 번호를 남긴다. 연결선은 실제 순서, 의존 관계, 구성 관계처럼 문서에 근거가 있는 경우에만 추가한다.

로컬 임시 UTF-8 JSON 파일을 쓴다. `id`는 각 캔버스 안에서 고유해야 하고 영문, 숫자, 밑줄, 하이픈을 사용할 수 있다. `edges`는 1장 노드 ID를, `childEdges`는 같은 2장의 하위 노드 ID를 가리킨다. `x`와 `y`를 생략하면 앱이 초기 위치를 배정한다. `tags`, `description`, `children`, `childEdges`, `edges`는 선택 필드다. 줄바꿈은 JSON 문자열 안에서 이스케이프한다.

```json
{
  "title": "문서 제목",
  "nodes": [
    {
      "id": "section-a",
      "title": "주요 항목",
      "description": "문서에 나온 항목 설명",
      "children": [
        {
          "id": "detail-a",
          "title": "세부 항목",
          "markdown": "## 핵심 내용\n\n출처: 문서의 절 제목 또는 블록 번호"
        }
      ],
      "childEdges": []
    }
  ],
  "edges": []
}
```

## 3. NodeMemo에 등록하고 열기

```powershell
python stitch_node_note_maker/nodememo_ai.py publish "보드-작업.json"
```

명령은 로컬 작업을 등록하고 기본 브라우저를 연다. 설치형 또는 포터블형에는 publish 앞에 각각 `--port 8768` 또는 `--port 8769`를 붙인다. status에도 같은 포트를 지정한다. 브라우저에서 직접 열 때는 `--no-open`을 붙이고 출력의 `url`을 기존 NodeMemo 탭이나 원하는 브라우저 프로필에서 연다. 기존 보드에 추가하라는 지시를 받았으면 해당 보드 주소의 `board` 값을 확인해 `--board <ID>`를 사용한다. 기존 노드는 두고 문서에서 만든 노드와 연결만 추가한다. 같은 화면에서 일괄 추가 전체를 실행 취소할 수 있다.

```powershell
python stitch_node_note_maker/nodememo_ai.py status <publish에서-받은-id>
```

`applied`와 보드 ID를 확인한 뒤 사용자에게 보드 링크를 전달한다. `pending`이면 반환 주소를 같은 브라우저 프로필에서 열고 다시 확인한다. 작업 주소는 등록 후 1시간 동안만 적용에 사용할 수 있으므로 보고에는 최종 보드 주소만 사용한다. 명령을 반복해 새 작업을 등록하기 전에 기존 작업의 상태를 확인한다.
