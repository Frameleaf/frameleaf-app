import { mount } from 'svelte';
import App from './App.svelte';
import { watchForms } from './point';
import './style.css';
import './look2.css';
watchForms();
mount(App, { target: document.getElementById('app')! });
