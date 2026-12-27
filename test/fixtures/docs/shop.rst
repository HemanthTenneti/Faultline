Paper shop
==========

.. http:get:: /papers/(int:paper_id)/sheets

   The sheets of a paper.

   :param int paper_id: the paper
   :query string sort: one of ``size``, ``name``
   :query int limit: how many. *Required*.
   :reqheader Authorization: a token
   :>json int id: the ID
   :statuscode 200: all fine

.. http:post:: /papers

   Add a paper.

   **Example request**:

   .. sourcecode:: http

      POST /papers HTTP/1.1
      Host: api.paper.example
      Content-Type: application/json

      {"name": "Laid", "weight": 90}

   **Example response**:

   .. sourcecode:: http

      HTTP/1.1 201 Created
      Content-Type: application/json

      {"id": 1}

   :<json string name: the name (required)
   :<json number weight: grams per square metre
