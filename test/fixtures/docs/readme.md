---
title: Paper shop API
---

<p align="center"><img src="logo.png"></p>

# Paper shop

Send requests to `http://localhost:4000`. To list papers, call `GET /papers`.

## Papers

### List papers

`GET /papers`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| page | integer | no | Page to show |

### Add a paper

```http
POST /papers HTTP/1.1
Content-Type: application/json

{ "name": "Laid", "weight": 90 }
```

Returns:

```json
{ "id": 1, "name": "Laid" }
```

### Delete a paper

```bash
curl -X DELETE http://localhost:4000/papers/42 -H "Authorization: Bearer PLANTED-SECRET"
```

### Change a paper: **PUT** `/papers/:id`

| Field | Type | Description |
|---|---|---|
| `name` | string | **Required**. The new name |
| `weight` | number | Weight in grams |
