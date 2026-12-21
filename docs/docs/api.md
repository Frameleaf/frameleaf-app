# API Reference and SDK Generation

Frameleaf describes its HTTP endpoints using the [OpenAPI](https://swagger.io/specification/) specification.

## Regenerating the Specification and TypeScript SDK

Server controller decorators from `@nestjs/swagger` define the request and response contracts. See the [NestJS OpenAPI guide](https://docs.nestjs.com/openapi/types-and-parameters) for decorator conventions.

During local development, the server exposes the current schema live at `/api/spec.json` without modifying repository files. Whenever you add, rename, or adjust an API route or DTO, rebuild the server and regenerate `open-api/frameleaf-openapi.json` along with the [oazapfts](https://github.com/oazapfts/oazapfts)-generated client SDK:

```bash
mise open-api
```

The updated TypeScript client output is written under `packages/sdk`.
