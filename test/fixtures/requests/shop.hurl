# Add a paper
POST http://localhost:4000/papers
Authorization: Bearer PLANTED-SECRET-1
{
  "name": "Laid",
  "weight": 90
}
HTTP 201
[Captures]
paper: jsonpath "$.id"

GET http://localhost:4000/papers/{{paper}}
[QueryStringParams]
full: true
HTTP 200
[Asserts]
jsonpath "$.name" == "Laid"

POST http://localhost:4000/login
[FormParams]
user: ada
password: PLANTED-SECRET-2
HTTP/1.1 200
