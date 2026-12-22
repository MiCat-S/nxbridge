
export const storeWork={
  obsHit:0,obsMiss:0,obsUncached:0,obsInvalidations:0,jsonParse:0,copyJson:0,
  peersScans:0,endpointsScans:0,activeEndpointsScans:0,pairsScans:0,waitingQuestionsScans:0,
};
export const fileWork={
  runtimeDirScans:0,claudeChildReads:0,pluginCacheChecks:0,claudeCapabilityChecks:0,frozenProfileReads:0,
  writerChecks:0,codexLogQueries:0,historyDirectories:0,
};

export const readBytesByFamily={
  codexHeader:0,codexSessionProfile:0,codexHealthProfile:0,codexPatrolProfile:0,codexHistory:0,codexTurnEvidence:0,
  codexPendingTools:0,codexSubagent:0,codexLogsDb:0,codexRuntimeWork:0,codexPromptImages:0,agyTranscript:0,sessionHistory:0,
};
export type ReadFamily=keyof typeof readBytesByFamily;
