import type { DataImportChunkResult } from "@zerocode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { assetFileResponse, SIGNED_URL_ROUTE_OPTIONS } from "../http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as DataTransfer from "./DataTransfer.ts";

const notFound = HttpServerResponse.text("Not Found", { status: 404 });

const layerDownloadRoute = HttpRouter.add(
  "GET",
  `${DataTransfer.DATA_EXPORT_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return notFound;
    const dataTransfer = yield* DataTransfer.DataTransfer;
    const file = yield* dataTransfer.findExport(
      url.value.pathname.slice(`${DataTransfer.DATA_EXPORT_ROUTE_PREFIX}/`.length),
    );
    if (file === null) return notFound;
    return yield* assetFileResponse(
      { ...file, download: true },
      request.method === "GET" ? request.headers.range : undefined,
      request.headers["if-range"],
      request.method === "HEAD" ? "HEAD" : "GET",
    ).pipe(Effect.orElseSucceed(() => notFound));
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

const layerUploadRoute = HttpRouter.add(
  "POST",
  `${DataTransfer.DATA_IMPORT_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return notFound;
    const offset = Number(url.value.searchParams.get("offset") ?? Number.NaN);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const dataTransfer = yield* DataTransfer.DataTransfer;
    // Keep the request stream in the route scope until the response is sent.
    const body = yield* Stream.toPull(request.stream);
    return yield* dataTransfer
      .receiveChunk(
        url.value.pathname.slice(`${DataTransfer.DATA_IMPORT_ROUTE_PREFIX}/`.length),
        offset,
        Stream.fromPull(Effect.succeed(body)),
      )
      .pipe(
        Effect.map((chunk) =>
          chunk === null
            ? notFound
            : HttpServerResponse.jsonUnsafe(
                { offset: chunk.offset } satisfies DataImportChunkResult,
                { status: chunk.accepted ? 200 : 409 },
              ),
        ),
        Effect.catchTags({
          DataTransferError: ({ reason }) =>
            Effect.succeed(HttpServerResponse.text(reason, { status: 422 })),
        }),
      );
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

export const layer = Layer.merge(layerDownloadRoute, layerUploadRoute);
