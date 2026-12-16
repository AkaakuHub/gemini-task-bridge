// The MCP tools' arguments are zod schemas (the SDK takes only zod), and job.proto describes the same
// arguments as NextJobRequest, GetJobChunkRequest and SubmitResultRequest. A field on one side only fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DescMessage } from '@bufbuild/protobuf';
import { getJobChunkInput, nextJobInput, submitResultInput } from '../src/mcp.ts';
import {
  GetJobChunkRequestSchema,
  NextJobRequestSchema,
  SubmitResultRequestSchema,
  SubmitToolCallSchema,
} from '../src/gen/gemini_task_bridge/v1/job_pb.ts';

function sameFields(schema: DescMessage, shape: object): void {
  assert.deepEqual(Object.keys(shape).toSorted(), schema.fields.map((f) => f.jsonName).toSorted(), schema.typeName);
}

test('next_job arguments match NextJobRequest', () => {
  sameFields(NextJobRequestSchema, nextJobInput);
});

test('get_job_chunk arguments match GetJobChunkRequest', () => {
  sameFields(GetJobChunkRequestSchema, getJobChunkInput);
});

test('submit_result arguments match SubmitResultRequest', () => {
  sameFields(SubmitResultRequestSchema, submitResultInput);
  assert.equal(submitResultInput.finish_reason.safeParse(undefined).success, false);
  sameFields(SubmitToolCallSchema, submitResultInput.tool_calls.unwrap().element.shape);
});
