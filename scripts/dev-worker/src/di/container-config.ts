import { BestEffort } from '../core/BestEffort.js';
import { ChatNotifier } from '../core/ChatNotifier.js';
import { Clock } from '../core/Clock.js';
import { Config, type Environment } from '../core/Config.js';
import { FailureReporter } from '../core/FailureReporter.js';
import { HttpClient } from '../core/HttpClient.js';
import { LoggerFactory } from '../core/LoggerFactory.js';
import { LogSink } from '../core/LogSink.js';
import { Metrics } from '../core/Metrics.js';
import { Container } from './container.js';

/**
 * The bindings every process shares (core). Each process root (lanes/worker, lanes/fast-lane, a CLI) calls this and
 * binds its own clients and services on top.
 */
export function createCoreContainer(env: Environment = process.env): Container {
  const container = new Container();
  container.bind(Config).toInstance(new Config(env));
  container.bind(LogSink).toSelf();
  container.bind(LoggerFactory).toSelf();
  container.bind(Clock).toSelf();
  container.bind(Metrics).toSelf();
  container.bind(ChatNotifier).toSelf();
  container.bind(FailureReporter).toSelf();
  container.bind(BestEffort).toSelf();
  container.bind(HttpClient).toSelf();
  return container;
}
