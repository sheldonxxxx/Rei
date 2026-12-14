"""Build the Mac form definitions from Rei's published OpenAPI document."""
from pathlib import Path
import json
import sys

root = Path(__file__).resolve().parents[1]
source = json.loads((root.parents[1] / "packages/protocol/generated/openapi.json").read_text())
definitions = source["components"]["schemas"]
def expand(item):
    if isinstance(item, list):
        return [expand(e) for e in item]
    if isinstance(item, dict):
        if "$ref" in item:
            return expand(definitions[item["$ref"].split("/")[-1]])
        return {k: expand(v) for k,v in item.items()}
    return item

routes = []
for path, methods in source["paths"].items():
    for method, op in methods.items():
        if op.get("deprecated"):
            continue
        content = op.get("requestBody",{}).get("content",{})
        responses = [mime for status,r in op["responses"].items() if status.startswith("2") for mime in r.get("content",{})]
        params = op.get("parameters",[])
        route = dict(path=path.removeprefix("/api/"), method=method.upper(), group=op["tags"][0],
                     title=op["summary"], help=op.get("description",""), parameters=params,
                     file="multipart/form-data" in content,
                     binary=bool(responses and "application/json" not in responses),
                     body=content.get("application/json",{}).get("schema"))
        routes.append(expand(route))
target = root / "Rei/Operations.json"
text = json.dumps(routes, ensure_ascii=False, separators=(",",":"))+"\n"
if "--check" in sys.argv:
    assert target.read_text() == text, "Refresh Operations.json"
else:
    target.write_text(text)
print(len(routes), "operations")
