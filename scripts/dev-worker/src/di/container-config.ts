import { BestEffort } from '../core/BestEffort';
import { ChatNotifier } from '../core/ChatNotifier';
import { Clock } from '../core/Clock';
import { Config } from '../core/Config';
import type { Environment } from '../types/environment';
import { FailureReporter } from '../core/FailureReporter';
import { HttpClient } from '../core/HttpClient';
import { LoggerFactory } from '../core/LoggerFactory';
import { LogSink } from '../core/LogSink';
import { Metrics } from '../core/Metrics';
import { TelegramGate } from '../core/TelegramGate';
import { TelegramOutage } from '../core/TelegramOutage';
import { Translator } from '../i18n/Translator';
import { Container } from './container';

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
  // Telegram's flood-control pause and outages, one per process (every Telegram call, the failure reports)
  container.bind(TelegramGate).toSelf();
  container.bind(TelegramOutage).toSelf();
  container.bind(FailureReporter).toSelf();
  container.bind(BestEffort).toSelf();
  container.bind(HttpClient).toSelf();
  // The chat language (src/i18n): every process that writes to the chat
  container.bind(Translator).toSelf();
  return container;
}
