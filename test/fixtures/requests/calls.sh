#!/bin/sh
TOKEN=PLANTED-SECRET-1
curl -s "http://localhost:4000/papers/42?full=true" -H "Authorization: Bearer $TOKEN"
curl -X POST http://localhost:4000/papers \
  -H 'Content-Type: application/json' \
  -d '{"name": "Laid", "weight": 90}'
curl -u ada:PLANTED-SECRET-2 -F file=@a.png http://localhost:4000/pictures
